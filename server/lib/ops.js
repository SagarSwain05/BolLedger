// Operations: health, status, crash capture, graceful shutdown, admin restart, free-tier keep-alive.
import os from 'node:os';
import { config } from './env.js';

const startedAt = new Date();
const errors = []; // ring buffer of recent errors
let geminiCheck = { ok: null, checkedAt: null, detail: 'not checked yet' };

export function recordError(where, err) {
  errors.unshift({ ts: new Date().toISOString(), where, message: String(err?.message || err).slice(0, 300) });
  errors.length = Math.min(errors.length, 20);
}

/** Cheap upstream check: GET the configured model with each key (no tokens consumed). */
export async function checkGemini() {
  if (!config.geminiApiKeys.length) return (geminiCheck = { ok: false, checkedAt: new Date().toISOString(), detail: 'no API key configured', keys: [] });
  const keys = await Promise.all(config.geminiApiKeys.map(async (k, i) => {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${config.liveModel}`, {
        headers: { 'x-goog-api-key': k }, signal: AbortSignal.timeout(5000),
      });
      const out = { key: `#${i + 1} …${k.slice(-4)}`, ok: r.ok, http: r.status };
      if (!r.ok) out.error = (await r.json().catch(() => ({})))?.error?.message?.slice(0, 200) || r.statusText;
      return out;
    } catch (e) {
      return { key: `#${i + 1} …${k.slice(-4)}`, ok: false, http: 0, error: e.name };
    }
  }));
  const healthy = keys.filter((k) => k.ok).length;
  geminiCheck = {
    ok: healthy > 0, checkedAt: new Date().toISOString(), keys,
    detail: `${healthy}/${keys.length} keys can reach ${config.liveModel}`,
  };
  return geminiCheck;
}

export function status({ store, liveSessions }) {
  const mem = process.memoryUsage();
  const db = store.db.prepare(`SELECT
      (SELECT COUNT(*) FROM ledger_transactions) AS transactions,
      (SELECT COUNT(*) FROM tool_events) AS tool_calls,
      (SELECT COUNT(*) FROM whatsapp_nudges) AS nudges`).get();
  return {
    ok: true,
    service: 'bolledger',
    version: process.env.RENDER_GIT_COMMIT?.slice(0, 7) || process.env.npm_package_version || 'dev',
    startedAt: startedAt.toISOString(),
    uptimeSec: Math.round(process.uptime()),
    node: process.version,
    host: { platform: process.platform, cpus: os.cpus().length, loadavg: os.loadavg().map((x) => +x.toFixed(2)) },
    memoryMb: { rss: +(mem.rss / 1048576).toFixed(1), heapUsed: +(mem.heapUsed / 1048576).toFixed(1) },
    gemini: { model: config.liveModel, voice: config.voice, keysConfigured: config.geminiApiKeys.length, ...geminiCheck },
    live: {
      activeSessions: liveSessions.size,
      sessions: [...liveSessions].map((s) => ({ id: s.id, ready: s.ready, ageSec: Math.round((Date.now() - s.startedAt) / 1000), reconnects: s.reconnects, keyFailovers: s.keyFailovers })),
    },
    db: { path: config.dbPath === ':memory:' ? ':memory:' : 'sqlite', ...db, latency: store.latencyStats() },
    restartEnabled: !!process.env.ADMIN_TOKEN,
    keepAlive: keepAliveUrl() ? 'on' : 'off',
    recentErrors: errors,
  };
}

const keepAliveUrl = () => (/^(1|true|yes)$/i.test(process.env.KEEP_ALIVE || '') ? process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL : null);

/** Optional: ping our own public URL every 10 min so a free-tier instance doesn't spin down. */
export function startKeepAlive() {
  const base = keepAliveUrl();
  if (!base) return;
  setInterval(() => fetch(`${base}/healthz`, { signal: AbortSignal.timeout(10000) }).catch((e) => recordError('keepalive', e)), 10 * 60 * 1000).unref();
  console.log(`  Keep-alive pinging ${base}/healthz every 10 min`);
}

/** Crash handling + graceful shutdown. On a fatal error we exit non-zero so the host (Render) restarts us. */
export function installProcessGuards({ server, liveSessions, store }) {
  let shuttingDown = false;
  const shutdown = (code, why) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = code;
    console.log(`[ops] shutting down (${why})`);
    for (const s of liveSessions) { try { s.client.sendJson({ type: 'error', code: 'SERVER_RESTART', message: 'Server restarting — reconnect in a few seconds.' }); s.stop(); } catch {} }
    server.close();
    try { store.db.close(); } catch {}
    setTimeout(() => process.exit(code), 400).unref();
  };
  process.on('SIGTERM', () => shutdown(0, 'SIGTERM'));
  process.on('SIGINT', () => shutdown(0, 'SIGINT'));
  process.on('unhandledRejection', (err) => { console.error('[ops] unhandledRejection', err); recordError('unhandledRejection', err); });
  process.on('uncaughtException', (err) => { console.error('[ops] uncaughtException', err); recordError('uncaughtException', err); shutdown(1, 'uncaughtException'); });
  return shutdown;
}
