// BolLedger server — node:http, node:sqlite (working store), built-in WebSocket client,
// hand-written WebSocket server; MongoDB (optional) for durable persistence.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { config, ROOT } from './lib/env.js';
import { acceptUpgrade } from './lib/ws.js';
import { allow, clientIp, sameOrigin } from './lib/ratelimit.js';
import { getStore } from './erp/store.js';
import { initPersistence, persistenceStatus, closePersistence } from './erp/persistence.js';
import { executeTool, listDrafts, TOOL_NAMES } from './erp/rulesEngine.js';
import { LiveSession, liveSessions, KEY_PATTERN } from './gemini/liveRelay.js';
import { voiceNote } from './gemini/tts.js';
import { status, checkGemini, installProcessGuards, startKeepAlive, recordError, requestRestart, onBeforeExit, probeKey } from './lib/ops.js';

const PUBLIC = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon',
};

const store = getStore();
// The latest owner brief is kept so a dashboard opened later still shows it.
let lastBrief = null;
store.on('change', (e) => { if (e.reason === 'brief') lastBrief = e.detail; if (e.reason === 'reset') lastBrief = null; });
const state = () => ({ ...store.snapshot(), drafts: listDrafts(), brief: lastBrief });

function send(res, code, body, headers = {}) {
  const isStr = typeof body === 'string' || Buffer.isBuffer(body);
  res.writeHead(code, { 'content-type': isStr ? 'text/plain; charset=utf-8' : 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(isStr ? body : JSON.stringify(body));
}

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw Object.assign(new Error('Body too large'), { http: 413 }); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('Invalid JSON'), { http: 400 }); }
}

// ---- Server-Sent Events: push live ERP state to every open dashboard ----
const sseClients = new Set();
let pending = null, pendingReasons = [];
store.on('change', (evt) => {
  pendingReasons.push(evt);
  if (pending) return;
  pending = setTimeout(() => {
    const payload = `event: state\ndata: ${JSON.stringify({ changes: pendingReasons, state: state() })}\n\n`;
    pending = null; pendingReasons = [];
    for (const res of sseClients) res.write(payload);
  }, 25);
});
setInterval(() => { for (const res of sseClients) res.write(': ping\n\n'); }, 20000).unref();

const PAGES = { '/': '/index.html', '/app': '/app.html', '/start': '/start.html', '/status': '/status.html' };
async function serveStatic(req, res, urlPath) {
  const rel = PAGES[urlPath] || decodeURIComponent(urlPath);
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden');
  try {
    const st = await stat(file);
    if (!st.isFile()) throw new Error('not file');
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(body);
  } catch {
    send(res, 404, 'Not found');
  }
}

let shutdown = () => {};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const ip = clientIp(req);
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'same-origin');
  res.setHeader('permissions-policy', 'microphone=(self)');
  try {
    // Every state-changing request: same-origin only (blocks cross-site abuse) + per-IP rate limit.
    if (req.method === 'POST') {
      if (!sameOrigin(req, config.allowedOrigins)) return send(res, 403, { error: 'Cross-origin request refused' });
      if (!allow('write', ip, config.limits.writesPerMinute)) return send(res, 429, { error: 'Too many requests — slow down.' }, { 'retry-after': '60' });
    }

    if (p === '/healthz') return send(res, 200, { ok: true, uptimeSec: Math.round(process.uptime()) });
    if (p === '/api/status' && req.method === 'GET') {
      if (url.searchParams.has('refresh') && allow('gemini-check', ip, 6)) await checkGemini();
      return send(res, 200, status({ store, liveSessions, persistence: persistenceStatus() }));
    }
    if (p === '/api/restart' && req.method === 'POST') {
      // Open to any visitor (no admin token), protected by a global cooldown + per-IP limit.
      if (!allow('restart', ip, 2, 10 * 60000)) return send(res, 429, { error: 'Restart limit reached for this device. Try later.' });
      const r = requestRestart(shutdown);
      if (!r.ok) return send(res, 429, { error: `Server was restarted recently. Try again in ${r.retryInSec}s.`, retryInSec: r.retryInSec });
      return send(res, 202, { ok: true, message: 'Restarting — the service comes back in a few seconds.' });
    }
    if (p === '/api/keys/verify' && req.method === 'POST') {
      if (!allow('verify', ip, 10)) return send(res, 429, { error: 'Too many key checks.' });
      const { apiKey } = await readJson(req);
      if (!KEY_PATTERN.test(String(apiKey || ''))) return send(res, 400, { ok: false, error: 'That does not look like a Gemini API key.' });
      const r = await probeKey(String(apiKey)); // checked, never stored or logged
      return send(res, r.ok ? 200 : 400, { ok: r.ok, model: config.liveModel, error: r.ok ? undefined : r.error });
    }
    if (p === '/api/config' && req.method === 'GET') {
      return send(res, 200, {
        model: config.liveModel, voice: config.voice,
        sharedKeyAvailable: config.allowSharedKey && config.geminiApiKeys.length > 0,
        nonBlockingTools: config.nonBlockingTools, merchant: config.merchant, tools: TOOL_NAMES, risk: config.risk,
        pricing: config.pricing, economics: config.economics, voiceFeatures: { affectiveDialog: config.affectiveDialog, proactiveAudio: config.proactiveAudio }, limits: { sharedSessionMinutes: config.limits.sharedSessionMinutes },
        durableStorage: persistenceStatus().enabled,
      });
    }
    if (p === '/api/state' && req.method === 'GET') return send(res, 200, state());
    if (p === '/api/events' && req.method === 'GET') {
      if (sseClients.size > 200) return send(res, 503, { error: 'Too many dashboards open' });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`event: state\ndata: ${JSON.stringify({ changes: [{ reason: 'init' }], state: state() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    const toolMatch = p.match(/^\/api\/tools\/([a-z_]+)$/);
    if (toolMatch && req.method === 'POST') {
      const args = await readJson(req);
      const out = await executeTool(toolMatch[1], args, { sessionId: 'CONSOLE', callId: `console-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` });
      return send(res, 200, out);
    }
    const payMatch = p.match(/^\/api\/nudges\/([A-Z0-9-]+)\/pay$/);
    if (payMatch && req.method === 'POST') {
      const n = store.nudge(payMatch[1]);
      if (!n) return send(res, 404, { error: 'Nudge not found' });
      if (n.paid) return send(res, 409, { error: 'Already paid' });
      const out = await executeTool('record_payment', { buyer_id: n.buyer_id, amount: n.amount, mode: 'upi', message_id: n.message_id }, { sessionId: 'UPI-WEBHOOK', callId: `upi-${n.message_id}` });
      return send(res, 200, out);
    }
    const voiceMatch = p.match(/^\/api\/nudges\/([A-Z0-9-]+)\/voice$/);
    if (voiceMatch && req.method === 'GET') {
      if (!allow('tts', ip, 6)) return send(res, 429, { error: 'Too many voice notes. Try again in a minute.' });
      const n = store.nudge(voiceMatch[1]);
      if (!n) return send(res, 404, { error: 'Nudge not found' });
      try {
        const audio = await voiceNote(n);
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': audio.length, 'cache-control': 'private, max-age=3600' });
        return res.end(audio);
      } catch (e) { recordError('tts', e); return send(res, 502, { error: 'Voice note unavailable right now.' }); }
    }
    if (p === '/api/reset' && req.method === 'POST') {
      if (!allow('reset', ip, 3)) return send(res, 429, { error: 'Too many resets.' });
      store.seed();
      return send(res, 200, { ok: true });
    }
    if (p.startsWith('/api/')) return send(res, 404, { error: 'Unknown endpoint' });
    if (req.method === 'GET') return serveStatic(req, res, p);
    return send(res, 405, 'Method not allowed');
  } catch (err) {
    if (err.http) return send(res, err.http, { error: err.message });
    console.error(err);
    recordError(`${req.method} ${p}`, err);
    return send(res, 500, { error: 'Internal error' });
  }
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  const ip = clientIp(req);
  if (url.pathname !== '/live' || !sameOrigin(req, config.allowedOrigins)) return socket.destroy();
  if (!allow('live', ip, config.limits.sessionStartsPerMinute)) {
    socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    return;
  }
  // Audio frames are 640 B at 50/s; cap payloads and message rate, drop silent connections.
  const conn = acceptUpgrade(req, socket, { maxPayload: 256 * 1024, maxMessagesPerSec: 200, idleTimeoutMs: 90000 });
  if (conn) new LiveSession(conn, { ip });
});

async function main() {
  try {
    const ps = await initPersistence(store);
    console.log(`  Storage: SQLite working store + ${ps.enabled ? `MongoDB (${ps.hydratedFrom === 'mongodb' ? 'restored from MongoDB' : 'seeded & pushed'})` : 'no durable store (set MONGODB_URI)'}`);
  } catch (err) {
    console.error('  MongoDB unavailable — continuing on SQLite only:', err.message);
    recordError('mongodb', err);
  }
  onBeforeExit(closePersistence);
  shutdown = installProcessGuards({ server, liveSessions });
  server.listen(config.port, '0.0.0.0', () => {
    console.log(`\n  BolLedger running → http://localhost:${config.port}`);
    console.log(`  Gemini model: ${config.liveModel}  voice: ${config.voice}  predefined keys: ${config.geminiApiKeys.length}  shared-key use: ${config.allowSharedKey ? 'allowed' : 'off (BYOK only)'}`);
    startKeepAlive();
    if (!process.env.NODE_TEST_CONTEXT) { checkGemini().catch(() => {}); setInterval(() => checkGemini().catch(() => {}), 5 * 60 * 1000).unref(); }
  });
}
main();

export default server;
