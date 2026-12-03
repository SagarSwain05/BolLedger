// End-to-end: browser client -> BolLedger relay -> MOCK Gemini Live server (no API key / network needed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { acceptUpgrade } from '../server/lib/ws.js';

const MOCK_PORT = 18931, APP_PORT = 18932;
process.env.BOLLEDGER_TEST = '1'; // never load .env (production secrets)
process.env.MONGODB_URI = '';
process.env.BOLLEDGER_DB = ':memory:';
process.env.GEMINI_API_KEYS = 'test-key';
process.env.GEMINI_LIVE_URL = `ws://127.0.0.1:${MOCK_PORT}/mock`;
process.env.PORT = String(APP_PORT);

let mockConn, mockServer, app, received = [];
const waitFor = async (pred, ms = 3000) => {
  const t = Date.now();
  while (Date.now() - t < ms) { const v = pred(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error('timeout');
};

before(async () => {
  mockServer = http.createServer();
  mockServer.on('upgrade', (req, socket) => {
    // The key must travel in a header, never in the URL.
    if (req.headers['x-goog-api-key'] !== 'test-key' || /key=/.test(req.url)) return socket.destroy();
    mockConn = acceptUpgrade(req, socket);
    mockConn.on('message', (d) => received.push(JSON.parse(String(d))));
  });
  mockServer.listen(MOCK_PORT);
  await once(mockServer, 'listening');
  app = (await import('../server/index.js')).default;
  if (!app.listening) await once(app, 'listening');
});
after(() => { mockServer.close(); app.close(); app.closeAllConnections?.(); });

test('full live loop: setup, audio both ways, tools, barge-in, cancellation rollback', async () => {
  const client = new WebSocket(`ws://127.0.0.1:${APP_PORT}/live`);
  client.binaryType = 'arraybuffer';
  const events = [], audioChunks = [];
  client.onmessage = (ev) => (typeof ev.data === 'string' ? events.push(JSON.parse(ev.data)) : audioChunks.push(ev.data));
  await once(client, 'open');
  await waitFor(() => events.find((e) => e.type === 'hello'));

  // 1) start -> relay sends setup with the right shape
  client.send(JSON.stringify({ type: 'start' }));
  const setup = (await waitFor(() => received.find((m) => m.setup))).setup;
  assert.match(setup.model, /^models\//);
  assert.deepEqual(setup.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.startOfSpeechSensitivity, 'START_SENSITIVITY_HIGH');
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs, 650);
  assert.ok(setup.inputAudioTranscription && setup.outputAudioTranscription);
  assert.ok(setup.contextWindowCompression.slidingWindow);
  const names = setup.tools[0].functionDeclarations.map((f) => f.name);
  for (const n of ['evaluate_credit_and_stock', 'commit_khata_dispatch', 'send_whatsapp_upi_nudge', 'get_daily_executive_brief']) assert.ok(names.includes(n));
  assert.match(setup.systemInstruction.parts[0].text, /Gupta Stores/);

  mockConn.sendJson({ setupComplete: {} });
  await waitFor(() => events.find((e) => e.type === 'status' && e.state === 'ready'));

  // 2) mic PCM (binary) -> realtimeInput.audio base64 @16k
  const pcm = new Int16Array(320).fill(1234);
  client.send(pcm.buffer);
  const audioMsg = await waitFor(() => received.find((m) => m.realtimeInput?.audio));
  assert.equal(audioMsg.realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  assert.equal(Buffer.from(audioMsg.realtimeInput.audio.data, 'base64').length, 640);

  // 3) model audio + transcripts -> client
  const out = Buffer.alloc(960, 7);
  mockConn.sendJson({ serverContent: { inputTranscription: { text: 'Gupta Stores ko 50 carton sarso tel' } } });
  mockConn.sendJson({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: out.toString('base64') } }] }, outputTranscription: { text: 'Ek second' } } });
  await waitFor(() => audioChunks.length === 1);
  assert.equal(audioChunks[0].byteLength, 960);
  assert.ok(events.find((e) => e.type === 'input_transcript' && /Gupta/.test(e.text)));
  assert.ok(events.find((e) => e.type === 'output_transcript'));

  // 3b) a turn where the model narrates that it's ignoring off-target speech never reaches the speaker
  mockConn.sendJson({ serverContent: { turnComplete: true } });
  const before = audioChunks.length;
  mockConn.sendJson({ serverContent: { outputTranscription: { text: 'No response needed.' }, modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: out.toString('base64') } }] } } });
  mockConn.sendJson({ serverContent: { turnComplete: true } });
  await waitFor(() => events.find((e) => e.type === 'suppressed'));
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(audioChunks.length, before);
  assert.ok(!events.some((e) => e.type === 'output_transcript' && /No response/.test(e.text)));

  // 4) tool call -> executed in-process -> toolResponse upstream
  mockConn.sendJson({ toolCall: { functionCalls: [{ id: 'fc-1', name: 'evaluate_credit_and_stock', args: { buyer_name: 'Gupta Stores', sku_query: 'sarso tel', quantity: 50, unit: 'carton' } }] } });
  const tr1 = await waitFor(() => received.find((m) => m.toolResponse?.functionResponses?.[0]?.id === 'fc-1'));
  assert.equal(tr1.toolResponse.functionResponses[0].response.status, 'RISK_WARNING');
  assert.equal(tr1.toolResponse.functionResponses[0].response.current_due, 45000);

  // 5) model voices the warning; a commit before the merchant answers is refused by the server
  mockConn.sendJson({ serverContent: { outputTranscription: { text: 'Gupta Stores ka ₹45,000 32 din se overdue hai…' } } });
  await new Promise((r) => setTimeout(r, 20));
  mockConn.sendJson({ toolCall: { functionCalls: [{ id: 'fc-early', name: 'commit_khata_dispatch', args: { buyer_id: 'BUY-01', sku_id: 'SKU-OIL-15', quantity: 50, payment_mode: 'credit', override_risk: true } }] } });
  const early = await waitFor(() => received.find((m) => m.toolResponse?.functionResponses?.[0]?.id === 'fc-early'));
  assert.equal(early.toolResponse.functionResponses[0].response.status, 'CONFIRMATION_NOT_HEARD');

  // barge-in: merchant interrupts with the correction
  mockConn.sendJson({ serverContent: { interrupted: true } });
  await waitFor(() => events.find((e) => e.type === 'interrupted'));
  await new Promise((r) => setTimeout(r, 5));
  mockConn.sendJson({ serverContent: { inputTranscription: { text: 'Ruko, 50 nahi sirf 20 carton, aur 20,000 ka link bhejo' } } });
  await new Promise((r) => setTimeout(r, 20));

  // 6) parallel tools in one toolCall (commit corrected qty + UPI nudge)
  mockConn.sendJson({ toolCall: { functionCalls: [
    { id: 'fc-2', name: 'commit_khata_dispatch', args: { buyer_id: 'BUY-01', sku_id: 'SKU-OIL-15', quantity: 20, payment_mode: 'credit', override_risk: true } },
    { id: 'fc-3', name: 'send_whatsapp_upi_nudge', args: { buyer_id: 'BUY-01', amount: 20000 } },
  ] } });
  const tr2 = await waitFor(() => received.find((m) => m.toolResponse?.functionResponses?.some((f) => f.id === 'fc-2')));
  const byId = Object.fromEntries(tr2.toolResponse.functionResponses.map((f) => [f.id, f.response]));
  assert.equal(byId['fc-2'].remaining_stock, 100);
  assert.equal(byId['fc-2'].order_value, 18400);
  assert.equal(byId['fc-3'].status, 'SENT');

  // 7) toolCallCancellation -> compensating rollback
  mockConn.sendJson({ toolCallCancellation: { ids: ['fc-2'] } });
  const cancel = await waitFor(() => events.find((e) => e.type === 'tool_cancelled'));
  assert.equal(cancel.rolledBack[0].status, 'REVERSED');
  const state = await fetch(`http://127.0.0.1:${APP_PORT}/api/state`).then((r) => r.json());
  assert.equal(state.inventory.find((k) => k.skuId === 'SKU-OIL-15').stockQty, 120);
  assert.equal(state.buyers.find((b) => b.id === 'BUY-01').currentDue, 45000);

  // 8) typed turn -> clientContent; latency report persisted
  client.send(JSON.stringify({ type: 'text', text: 'Aaj ka hisaab batao' }));
  await waitFor(() => received.find((m) => m.clientContent?.turns?.[0]?.parts?.[0]?.text === 'Aaj ka hisaab batao'));
  client.send(JSON.stringify({ type: 'latency', ms: 420 }));
  await waitFor(async () => true);
  await new Promise((r) => setTimeout(r, 50));
  const st2 = await fetch(`http://127.0.0.1:${APP_PORT}/api/state`).then((r) => r.json());
  assert.equal(st2.latency.p50, 420);

  // 9) session resumption handle + reconnect after unexpected upstream close
  mockConn.sendJson({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle-123' } });
  await new Promise((r) => setTimeout(r, 30));
  received = [];
  mockConn.close(1011, 'server restart');
  const resumedSetup = await waitFor(() => received.find((m) => m.setup), 4000);
  assert.equal(resumedSetup.setup.sessionResumption.handle, 'handle-123');
  client.close();
});

test('push-to-talk: server VAD off, activity markers forwarded, reply language in prompt', async () => {
  received = [];
  const client = new WebSocket(`ws://127.0.0.1:${APP_PORT}/live`);
  const events = [];
  client.onmessage = (ev) => typeof ev.data === 'string' && events.push(JSON.parse(ev.data));
  await once(client, 'open');
  client.send(JSON.stringify({ type: 'start', mode: 'ptt', lang: 'odia-en' }));
  const setup = (await waitFor(() => received.find((m) => m.setup))).setup;
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.disabled, true);
  assert.match(setup.systemInstruction.parts[0].text, /REPLY LANGUAGE PREFERENCE: Reply in Odia/);
  mockConn.sendJson({ setupComplete: {} });
  await waitFor(() => events.find((e) => e.state === 'ready' && e.mode === 'ptt'));
  client.send(JSON.stringify({ type: 'activity_start' }));
  client.send(new Int16Array(320).buffer);
  client.send(JSON.stringify({ type: 'activity_end' }));
  await waitFor(() => received.some((m) => m.realtimeInput?.activityStart) && received.some((m) => m.realtimeInput?.activityEnd));
  const order = received.filter((m) => m.realtimeInput).map((m) => Object.keys(m.realtimeInput)[0]);
  assert.deepEqual(order, ['activityStart', 'audio', 'activityEnd']);
  client.close();
});

test('REST + static + SSE endpoints', async () => {
  const base = `http://127.0.0.1:${APP_PORT}`;
  assert.match(await fetch(base + '/').then((r) => r.text()), /Bolo\. <em>Khata ho gaya/); // landing
  assert.match(await fetch(base + '/app').then((r) => r.text()), /BolLedger Command Center/);
  assert.match(await fetch(base + '/start').then((r) => r.text()), /Set up your counter/);
  assert.equal((await fetch(base + '/../package.json')).status, 404);
  assert.equal((await fetch(base + '/healthz').then((r) => r.json())).ok, true);
  const st = await fetch(base + '/api/status').then((r) => r.json());
  assert.equal(st.ok, true); assert.ok(st.uptimeSec >= 0); assert.equal(st.gemini.predefinedKeys, 1);
  assert.doesNotMatch(JSON.stringify(st), /test-key/); // no key material in public status
  // Contract with public/status.html: every field it renders must exist.
  for (const path of ['uptimeSec', 'startedAt', 'version', 'keepAlive', 'node', 'host.loadavg', 'memoryMb.rss', 'gemini.model', 'gemini.detail',
    'live.activeSessions', 'live.sharedKeySessions', 'live.ownKeySessions', 'db.transactions', 'db.tool_calls', 'db.nudges', 'db.latency',
    'storage.durable', 'storage.enabled', 'restart.availableInSec', 'recentErrors']) {
    assert.notEqual(path.split('.').reduce((o, k) => o?.[k], st), undefined, `status field missing: ${path}`);
  }
  const cfg = await fetch(base + '/api/config').then((r) => r.json());
  assert.equal(cfg.sharedKeyAvailable, true);
  assert.ok(cfg.pricing.inAudio > 0);
  // Cross-site browser writes are refused; same-origin is fine.
  assert.equal((await fetch(base + '/api/reset', { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403);
  // A freshly started server refuses restarts (cooldown counts from boot, so restart loops are impossible).
  const rs = await fetch(base + '/api/restart', { method: 'POST' });
  assert.equal(rs.status, 429);
  assert.ok((await rs.json()).retryInSec > 0);
  assert.equal((await fetch(base + '/api/keys/verify', { method: 'POST', body: JSON.stringify({ apiKey: 'nope' }) })).status, 400);
  const r = await fetch(base + '/api/tools/get_stock', { method: 'POST', body: '{}' }).then((x) => x.json());
  assert.equal(r.response.items.length, 6);
  const nudge = await fetch(base + '/api/tools/send_whatsapp_upi_nudge', { method: 'POST', body: JSON.stringify({ buyer_name: 'Ramesh', amount: 5000 }) }).then((x) => x.json());
  const paid = await fetch(`${base}/api/nudges/${nudge.response.message_id}/pay`, { method: 'POST' }).then((x) => x.json());
  assert.equal(paid.response.updated_due, 33000);
  const ctl = new AbortController();
  const sse = await fetch(base + '/api/events', { signal: ctl.signal });
  const reader = sse.body.getReader();
  const { value } = await reader.read();
  assert.match(new TextDecoder().decode(value), /event: state/);
  ctl.abort();
});
