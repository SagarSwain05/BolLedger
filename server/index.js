// BolLedger server — zero npm dependencies (node:http, node:sqlite, built-in WebSocket client).
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { config, ROOT } from './lib/env.js';
import { acceptUpgrade } from './lib/ws.js';
import { getStore } from './erp/store.js';
import { executeTool, listDrafts, TOOL_NAMES } from './erp/rulesEngine.js';
import { LiveSession, liveSessions } from './gemini/liveRelay.js';
import { status, checkGemini, installProcessGuards, startKeepAlive, recordError } from './lib/ops.js';
import { timingSafeEqual } from 'node:crypto';

const PUBLIC = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon',
};

const store = getStore();
const state = () => ({ ...store.snapshot(), drafts: listDrafts() });

function send(res, code, body, headers = {}) {
  const isStr = typeof body === 'string' || Buffer.isBuffer(body);
  res.writeHead(code, { 'content-type': isStr ? 'text/plain; charset=utf-8' : 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(isStr ? body : JSON.stringify(body));
}

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new Error('Body too large'); chunks.push(c); }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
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

async function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : decodeURIComponent(urlPath);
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('permissions-policy', 'microphone=(self)');
  try {
    if (p === '/healthz') return send(res, 200, { ok: true, uptimeSec: Math.round(process.uptime()) });
    if (p === '/api/status' && req.method === 'GET') {
      if (url.searchParams.has('refresh')) await checkGemini();
      return send(res, 200, status({ store, liveSessions }));
    }
    if (p === '/api/admin/restart' && req.method === 'POST') {
      const token = process.env.ADMIN_TOKEN || '';
      const given = Buffer.from(String(req.headers['x-admin-token'] || ''));
      if (!token) return send(res, 403, { error: 'Restart disabled: set ADMIN_TOKEN on the server.' });
      if (given.length !== token.length || !timingSafeEqual(given, Buffer.from(token))) return send(res, 401, { error: 'Invalid admin token' });
      send(res, 202, { ok: true, message: 'Restarting — the host brings the service back in a few seconds.' });
      // Exit non-zero so Render (or any supervisor) restarts the process.
      setTimeout(() => shutdown(1, 'admin restart'), 200);
      return;
    }
    if (p === '/api/config' && req.method === 'GET') {
      return send(res, 200, {
        model: config.liveModel, voice: config.voice, hasKey: !!config.geminiApiKey,
        nonBlockingTools: config.nonBlockingTools, merchant: config.merchant, tools: TOOL_NAMES, risk: config.risk,
      });
    }
    if (p === '/api/state' && req.method === 'GET') return send(res, 200, state());
    if (p === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`event: state\ndata: ${JSON.stringify({ changes: [{ reason: 'init' }], state: state() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    const toolMatch = p.match(/^\/api\/tools\/([a-z_]+)$/);
    if (toolMatch && req.method === 'POST') {
      const args = await readJson(req);
      const out = await executeTool(toolMatch[1], args, { sessionId: 'REST', callId: `rest-${Date.now()}` });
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
    if (p === '/api/reset' && req.method === 'POST') { store.seed(); return send(res, 200, { ok: true }); }
    if (p.startsWith('/api/')) return send(res, 404, { error: 'Unknown endpoint' });
    if (req.method === 'GET') return serveStatic(req, res, p);
    return send(res, 405, 'Method not allowed');
  } catch (err) {
    console.error(err);
    recordError(`${req.method} ${p}`, err);
    return send(res, 500, { error: err.message });
  }
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/live') return socket.destroy();
  const conn = acceptUpgrade(req, socket);
  if (conn) new LiveSession(conn);
});

const shutdown = installProcessGuards({ server, liveSessions, store });

server.listen(config.port, '0.0.0.0', () => {
  console.log(`\n  BolLedger running → http://localhost:${config.port}`);
  console.log(`  Gemini model: ${config.liveModel}  voice: ${config.voice}  keys: ${config.geminiApiKeys.length || 'MISSING (set GEMINI_API_KEYS in .env)'}`);
  console.log(`  Database: ${config.dbPath}\n`);
  startKeepAlive();
  if (!process.env.NODE_TEST_CONTEXT) { checkGemini().catch(() => {}); setInterval(() => checkGemini().catch(() => {}), 5 * 60 * 1000).unref(); }
});

export default server;
