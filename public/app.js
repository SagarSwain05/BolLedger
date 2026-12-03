// BolLedger Command Center — client session controller & telemetry engine.
import { AudioEngine, drawScope } from './audio.js';
import { detectLanguage, tagEntities } from './lang.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const inr = (n) => (n == null || Number.isNaN(Number(n)) ? '—' : '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 }));
const time = (iso) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

const audio = new AudioEngine();
let ws = null, live = false, sessionId = null;
let erp = null, prevErp = null, lastBrief = null;
const traceCards = new Map(); // callId -> element
let toolCount = 0;

// ---------------------------------------------------------------- toast / status
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), err ? 6000 : 3000);
}
function setConn(state, text) {
  const p = $('#connPill');
  p.className = 'pill ' + ({ ready: 'ok', connecting: 'busy', resuming: 'busy', error: 'err' }[state] || '');
  $('#connText').textContent = text;
}

// ---------------------------------------------------------------- config
const cfg = await fetch('/api/config').then((r) => r.json());
$('#merchantName').textContent = cfg.merchant.name;
$('#modelPill').textContent = cfg.model;
// ---------------------------------------------------------------- bring-your-own Gemini key (browser-only storage)
const KEY_STORE = 'bolledger.geminiKey';
const loadKey = () => { try { return localStorage.getItem(KEY_STORE) || ''; } catch { return ''; } };
const saveKey = (k) => { try { k ? localStorage.setItem(KEY_STORE, k) : localStorage.removeItem(KEY_STORE); } catch {} };
function renderKeyMode() {
  const own = !!loadKey();
  $('#keyMode').textContent = own ? 'Your key' : cfg.sharedKeyAvailable ? 'Demo key' : 'Add key';
  $('#keyBtn').classList.toggle('primary', !own && !cfg.sharedKeyAvailable);
}
function openKeyDialog(msg) {
  $('#keyInput').value = loadKey();
  $('#keyMsg').textContent = msg || '';
  $('#sharedNote').textContent = cfg.sharedKeyAvailable
    ? `Without your own key, a shared demo key is used (sessions limited to ${cfg.limits.sharedSessionMinutes} min, few at a time).`
    : 'This deployment has no shared key — a personal key is required for live voice.';
  $('#keyDialog').showModal();
}
async function testKey(k) {
  const r = await fetch('/api/keys/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ apiKey: k }) });
  return r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
}
$('#keyBtn').addEventListener('click', () => openKeyDialog());
$('#keyTest').addEventListener('click', async () => {
  const k = $('#keyInput').value.trim();
  $('#keyMsg').textContent = 'Checking…';
  const r = await testKey(k);
  $('#keyMsg').textContent = r.ok ? `✅ Key works with ${r.model}.` : `❌ ${r.error || 'Key rejected'}`;
});
$('#keySave').addEventListener('click', async () => {
  const k = $('#keyInput').value.trim();
  if (!k) { saveKey(''); renderKeyMode(); $('#keyDialog').close(); return; }
  $('#keyMsg').textContent = 'Checking…';
  const r = await testKey(k);
  if (!r.ok) { $('#keyMsg').textContent = `❌ ${r.error || 'Key rejected'}`; return; }
  saveKey(k); renderKeyMode(); $('#keyDialog').close(); toast('Your Gemini key is saved in this browser.');
});
$('#keyClear').addEventListener('click', () => { saveKey(''); $('#keyInput').value = ''; renderKeyMode(); $('#keyMsg').textContent = 'Removed from this browser.'; });
renderKeyMode();
if (!cfg.sharedKeyAvailable && !loadKey()) $('#micHint').textContent = 'Add your Gemini API key (🔑) for live voice. The offline console works without one.';

// ---------------------------------------------------------------- local VAD + latency stopwatch
// t0 = end of the merchant's speech (last voiced 20 ms frame); t1 = first model audio chunk.
const vad = { floor: 0.006, speaking: false, voicedRun: 0, silentRun: 0, lastVoiceAt: 0, onsetAt: 0 };
let awaitingReply = false, speechEndAt = 0, turnAudioStarted = false;
let bargeOnsetAt = 0, duckTimer = null;

function onMicFrame({ pcm, rms }) {
  if (ws?.readyState === 1 && live) ws.send(pcm);
  const now = performance.now();
  if (!vad.speaking) vad.floor = vad.floor * 0.97 + Math.min(rms, 0.05) * 0.03;
  const thr = Math.max(0.012, vad.floor * 2.8);
  document.querySelector('.orb').style.setProperty('--lvl', Math.min(1, rms * 8).toFixed(3));
  if (rms > thr) {
    vad.voicedRun++; vad.silentRun = 0; vad.lastVoiceAt = now;
    if (!vad.speaking && vad.voicedRun >= 3) {
      vad.speaking = true; vad.onsetAt = now - 60;
      awaitingReply = false;
      $('#tVad').textContent = 'merchant speaking';
      if (audio.isPlaying) localBargeIn(now);
    }
  } else {
    vad.voicedRun = 0; vad.silentRun++;
    if (vad.speaking && vad.silentRun >= 12) { // 240 ms of silence = local end-of-speech
      vad.speaking = false;
      speechEndAt = vad.lastVoiceAt; awaitingReply = true; turnAudioStarted = false;
      $('#tVad').textContent = 'waiting for Gemini…';
    }
  }
}

function localBargeIn(now) {
  bargeOnsetAt = now;
  if (!$('#duckToggle').checked) return;
  audio.duck(0.12); // instant perceived stop; Gemini's `interrupted` then flushes the buffer
  clearTimeout(duckTimer);
  duckTimer = setTimeout(() => audio.duck(1), 1200); // false alarm (noise) -> restore volume
}

function recordLatency(ms) {
  ms = Math.round(ms);
  $('#latValue').textContent = `${ms} ms`;
  $('#tLat').textContent = `${ms} ms`;
  const b = $('#latBadge');
  b.classList.toggle('slow', ms > 1500);
  b.classList.remove('glow'); void b.offsetWidth; b.classList.add('glow');
  ws?.readyState === 1 && ws.send(JSON.stringify({ type: 'latency', ms }));
}

audio.on('playStart', () => { $('.orb').classList.add('agent'); $('#tVad').textContent = 'agent speaking'; });
audio.on('playEnd', () => { $('.orb').classList.remove('agent'); if (live) $('#tVad').textContent = 'listening'; });
audio.on('cleared', (t) => {
  if (bargeOnsetAt) {
    $('#tBarge').textContent = `${Math.round(t - bargeOnsetAt)} ms`;
    bargeOnsetAt = 0;
  }
  clearTimeout(duckTimer);
  setTimeout(() => audio.duck(1), 50);
});

// ---------------------------------------------------------------- transcript
let userBubble = null, agentBubble = null;
function bubble(kind, text = '') {
  const tr = $('#transcript');
  tr.querySelector('.empty')?.remove();
  const el = document.createElement('div');
  el.className = `bubble ${kind}`;
  el.innerHTML = `<span class="who">${kind === 'user' ? 'Merchant' : kind === 'agent' ? 'BolLedger' : ''}</span><span class="txt"></span>`;
  el.dataset.raw = text;
  el.querySelector('.txt').innerHTML = tagEntities(text, erp);
  tr.append(el);
  while (tr.children.length > 80) tr.firstChild.remove();
  tr.scrollTop = tr.scrollHeight;
  return el;
}
function appendTo(el, text) {
  el.dataset.raw += text;
  el.querySelector('.txt').innerHTML = tagEntities(el.dataset.raw, erp);
  $('#transcript').scrollTop = $('#transcript').scrollHeight;
}
function sys(text) { bubble('sys', text); }

function onInputTranscript(text) {
  if (!userBubble) { agentBubble = null; userBubble = bubble('user'); }
  appendTo(userBubble, text);
  const lang = detectLanguage(userBubble.dataset.raw);
  if (lang) $('#tLang').textContent = lang;
}
function onOutputTranscript(text) {
  if (!agentBubble) { userBubble = null; agentBubble = bubble('agent'); }
  appendTo(agentBubble, text);
}

// ---------------------------------------------------------------- live session
function connectWs() {
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`);
    sock.binaryType = 'arraybuffer';
    sock.onopen = () => resolve(sock);
    sock.onerror = () => reject(new Error('Could not open /live socket'));
    sock.onclose = () => { if (ws === sock) { ws = null; if (live) stopLive('Connection closed'); } };
    sock.onmessage = (ev) => (typeof ev.data === 'string' ? onEvent(JSON.parse(ev.data)) : onModelAudio(ev.data));
  });
}

function onModelAudio(buf) {
  if (awaitingReply && !turnAudioStarted) {
    turnAudioStarted = true; awaitingReply = false;
    recordLatency(performance.now() - speechEndAt);
  }
  audio.play(buf);
}

function onEvent(m) {
  switch (m.type) {
    case 'hello': sessionId = m.sessionId; break;
    case 'status':
      if (m.state === 'ready') { setConn('ready', `Live · ${m.keyMode === 'own' ? 'your key' : 'demo key'} · ${m.setupMs} ms`); $('#tVad').textContent = 'listening'; sys('Gemini Live connected. Bolo!'); }
      else if (m.state === 'connecting') setConn('connecting', 'Connecting…');
      else if (m.state === 'resuming') { setConn('resuming', 'Resuming…'); sys(m.detail); }
      else if (m.state === 'go_away') sys(`Gemini will rotate connection in ${m.timeLeft}; session resumption armed.`);
      else if (m.state === 'closed') setConn('', 'Closed');
      break;
    case 'error':
      setConn('error', 'Error'); toast(m.message, true); sys(`⚠ ${m.message}`);
      if (['NEED_API_KEY', 'BAD_KEY', 'SHARED_KEY_BUSY'].includes(m.code)) { stopLive(); openKeyDialog(m.message); }
      if (['SESSION_TIME_LIMIT', 'TOO_MANY_SESSIONS', 'SERVER_RESTART'].includes(m.code)) stopLive(m.code === 'SERVER_RESTART' ? 'Server restarting' : 'Session ended');
      break;
    case 'input_transcript': onInputTranscript(m.text); break;
    case 'output_transcript': onOutputTranscript(m.text); break;
    case 'interrupted':
      audio.clear();
      if (agentBubble) agentBubble.classList.add('interrupted');
      agentBubble = null;
      $('#tVad').textContent = 'barge-in → listening';
      break;
    case 'turn_complete': agentBubble = null; userBubble = null; break;
    case 'tool_call': traceStart(m.id, m.name, m.args); break;
    case 'tool_cancelled': traceCancelled(m.id, m.rolledBack); break;
    case 'usage': renderUsage(m.usage); break;
    default:
  }
}

async function startLive() {
  try {
    if (!cfg.sharedKeyAvailable && !loadKey()) return openKeyDialog('Add a key to start a live session.');
    ws = await connectWs();
    await audio.startMic(onMicFrame);
    applyAcousticControls();
    ws.send(JSON.stringify({ type: 'start', apiKey: loadKey() || undefined }));
    live = true;
    $('#micBtn').setAttribute('aria-pressed', 'true');
    $('#micHint').textContent = 'Live · speak naturally, interrupt any time · tap to end';
  } catch (e) {
    toast(e.name === 'NotAllowedError' ? 'Microphone permission denied.' : e.message, true);
    stopLive();
  }
}
function stopLive(reason) {
  live = false;
  try { ws?.send(JSON.stringify({ type: 'audio_end' })); ws?.send(JSON.stringify({ type: 'stop' })); } catch {}
  ws?.close(); ws = null;
  audio.stopMic(); audio.clear();
  $('#micBtn').setAttribute('aria-pressed', 'false');
  $('#micHint').textContent = 'Tap to start shift · 16 kHz up / 24 kHz down';
  $('#tVad').textContent = 'idle';
  setConn('', reason || 'Offline');
}
$('#micBtn').addEventListener('click', () => (live ? stopLive() : startLive()));

$('#textForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('#textInput').value.trim();
  if (!text) return;
  if (!ws || ws.readyState !== 1) {
    if (!cfg.sharedKeyAvailable && !loadKey()) return openKeyDialog('Typed turns go to Gemini too — add a key, or use the offline console.');
    ws = await connectWs();
    await audio.initPlayback();
    ws.send(JSON.stringify({ type: 'start', apiKey: loadKey() || undefined }));
    await new Promise((r) => setTimeout(r, 900));
  }
  agentBubble = null; userBubble = bubble('user', text); userBubble = null;
  $('#tLang').textContent = detectLanguage(text) || '—';
  speechEndAt = performance.now(); awaitingReply = true; turnAudioStarted = false;
  ws.send(JSON.stringify({ type: 'text', text }));
  $('#textInput').value = '';
});

function applyAcousticControls() {
  audio.setGate($('#gateToggle').checked, Number($('#gateLevel').value) / 1000);
  const n = Number($('#noiseLevel').value) / 100;
  audio.setNoise(n);
  $('#noiseVal').textContent = n ? `${Math.round(n * 100)}%` : 'off';
  $('#tNoise').textContent = `WebRTC NS + HPF${$('#gateToggle').checked ? ' + gate' : ''}${n ? ` · noise ${Math.round(n * 100)}%` : ''}`;
}
for (const id of ['#gateToggle', '#gateLevel', '#noiseLevel']) $(id).addEventListener('input', applyAcousticControls);

drawScope($('#scope'), () => [audio.micAnalyser, audio.outAnalyser], ['#0f766e', '#2563eb']);

// ---------------------------------------------------------------- usage / cost
// Estimate only: per-1M-token prices + FX come from server config (PRICE_* / USD_INR env vars).
const PRICE = { ...cfg.pricing, fx: cfg.pricing.usdInr };
function renderUsage(u) {
  const pick = (details, mod) => (details || []).filter((d) => d.modality === mod).reduce((a, d) => a + (d.tokenCount || 0), 0);
  const inA = pick(u.promptTokensDetails, 'AUDIO'), outA = pick(u.responseTokensDetails, 'AUDIO');
  const inT = (u.promptTokenCount || 0) - inA, outT = (u.responseTokenCount || 0) - outA;
  const usd = (inA * PRICE.inAudio + outA * PRICE.outAudio + inT * PRICE.inText + outT * PRICE.outText) / 1e6;
  $('#costPill').textContent = `${(u.totalTokenCount || 0).toLocaleString()} tok · ≈₹${(usd * PRICE.fx).toFixed(2)}`;
}

// ---------------------------------------------------------------- tool trace (Zone 2)
const TOOL_LABEL = {
  evaluate_credit_and_stock: 'Credit + stock check', commit_khata_dispatch: 'Atomic dispatch + khata',
  send_whatsapp_upi_nudge: 'WhatsApp UPI nudge', get_daily_executive_brief: 'Daily owner brief',
  record_payment: 'Payment received', reverse_dispatch: 'Reverse dispatch', get_buyer_khata: 'Khata lookup', get_stock: 'Stock lookup',
};
function toneOf(status) {
  if (['OK', 'COMMITTED', 'SENT', 'RECORDED', 'REVERSED'].includes(status)) return 'ok';
  if (['RISK_WARNING', 'REQUIRES_CONFIRMATION', 'CONFIRMATION_NOT_HEARD', 'EVALUATE_FIRST', 'AMBIGUOUS_BUYER', 'AMBIGUOUS_SKU', 'FRACTIONAL_QUANTITY'].includes(status)) return 'warn';
  return 'bad';
}
function traceStart(id, name, args) {
  const el = document.createElement('li');
  el.className = 'tcard pending';
  el.innerHTML = `<header><code class="fn">${esc(name)}()</code><span class="meta"><span class="src">voice</span><span class="badge info">running…</span></span></header>
    <small>${esc(TOOL_LABEL[name] || '')}</small><pre>${esc(JSON.stringify(args, null, 1))}</pre>`;
  $('#trace').prepend(el);
  traceCards.set(id, el);
}
function traceFill(ev) {
  let el = ev.call_id ?? ev.callId ? traceCards.get(ev.call_id ?? ev.callId) : null;
  const name = ev.tool_name ?? ev.toolName, args = ev.args, res = ev.result || {};
  const ms = ev.execution_ms ?? ev.executionMs, sid = ev.session_id ?? ev.sessionId;
  const status = ev.status || res.status || 'OK';
  if (!el) {
    el = document.createElement('li');
    $('#trace').prepend(el);
    if (ev.call_id ?? ev.callId) traceCards.set(ev.call_id ?? ev.callId, el);
  }
  const tone = toneOf(status);
  if (el.classList.contains('cancelled')) return;
  el.className = `tcard ${tone}`;
  const src = sid && String(sid).startsWith('SES') ? 'voice' : sid === 'UPI-WEBHOOK' ? 'upi webhook' : 'console';
  pingZone('zone2');
  const g = ev.guardrail ? `<div class="guard ${tone === 'bad' ? 'bad' : tone === 'ok' ? 'ok' : ''}">⚠️ ${esc(ev.guardrail)}</div>` : '';
  el.innerHTML = `<header><code class="fn">${esc(name)}()</code><span class="meta"><span class="src">${src}</span><span class="badge ${esc(status)}">${esc(status)}</span><span class="ms">${ms ?? '—'} ms</span></span></header>
    <small>${esc(TOOL_LABEL[name] || '')}</small>
    <pre>${esc(JSON.stringify(args, null, 1))}</pre>${g}
    <details><summary>Result returned to Gemini</summary><pre>${esc(JSON.stringify(res, null, 1))}</pre></details>`;
  toolCount++;
  $('#tTools').textContent = `${toolCount} calls · last ${ms ?? '—'} ms`;
  $('#traceCount').textContent = `${toolCount} calls`;
}
function traceCancelled(id, rolledBack) {
  const el = traceCards.get(id);
  if (!el) return;
  el.className = 'tcard cancelled';
  el.querySelector('.meta').innerHTML = '<span class="badge CANCELLED">CANCELLED · barge-in</span>';
  const note = document.createElement('div');
  note.className = 'guard bad';
  note.textContent = rolledBack?.length ? `Rolled back: ${rolledBack.map((r) => r.reversal_tx_id || r.message_id).join(', ')}` : 'Cancelled before any mutation';
  el.append(note);
}

// ---------------------------------------------------------------- ERP rendering (Zone 3)
function riskBar(b) {
  const pct = Math.min(100, b.utilizationPct);
  const cls = b.riskStatus === 'BLOCKED' ? 'bad' : b.riskStatus === 'WARNING' ? 'warn' : '';
  return `<div class="bar"><i class="${cls}" style="width:${pct}%"></i></div><small>${b.utilizationPct}% used</small>`;
}
function renderKhata() {
  const prev = new Map((prevErp?.buyers || []).map((b) => [b.id, b]));
  $('#khataBody').innerHTML = erp.buyers.map((b) => {
    const p = prev.get(b.id);
    const flash = p && (p.currentDue !== b.currentDue || p.riskStatus !== b.riskStatus) ? (b.currentDue > p.currentDue ? 'flash-warn' : 'flash-up') : '';
    return `<tr class="${flash}"><td><b>${esc(b.name)}</b><small>${esc(b.id)} · ${({ hi: 'Hindi', or: 'Odia', en: 'English' })[b.preferredLanguage]} · ${b.creditDays} d terms</small></td>
      <td class="num">${inr(b.creditLimit)}</td><td class="num"><b>${inr(b.currentDue)}</b>${riskBar(b)}</td>
      <td class="num">${b.overdueDays ? `${b.overdueDays} d<small>${inr(b.overdueAmount)}</small>` : '—'}${b.advanceBalance ? `<small class="adv">adv ${inr(b.advanceBalance)}</small>` : ''}</td><td><span class="badge ${b.riskStatus}">${b.riskStatus}</span></td></tr>`;
  }).join('');
  const total = erp.buyers.reduce((a, b) => a + b.currentDue, 0);
  $('#khataFoot').textContent = `Total receivables ${inr(total)} · ageing per invoice due date (IST ${erp.today}) · Rules: WARNING if overdue > ${cfg.risk.overdueDaysWarning} d or utilisation > ${cfg.risk.utilizationWarning * 100}% · BLOCKED if overdue > ${cfg.risk.overdueDaysBlocked} d or limit exhausted.`;
}
function renderStock() {
  const prev = new Map((prevErp?.inventory || []).map((k) => [k.skuId, k]));
  $('#stockBody').innerHTML = erp.inventory.map((k) => {
    const p = prev.get(k.skuId);
    const flash = p && p.stockQty !== k.stockQty ? 'flash-warn' : '';
    return `<tr class="${flash}"><td><b>${esc(k.name)}</b><small>${esc(k.aliases.slice(0, 3).join(' · '))}</small></td>
      <td class="num">${inr(k.unitPrice)}<small>GST ${k.gstRate}% incl.</small></td>
      <td class="num"><b>${k.stockQty}</b> <small>${esc(k.unit)} · reorder &lt; ${k.reorderThreshold}</small></td>
      <td>${k.lowStock ? '<span class="badge LOW">LOW STOCK</span>' : '<span class="badge OK">OK</span>'}</td></tr>`;
  }).join('');
}
function renderLedger() {
  const name = (id) => erp.buyers.find((b) => b.id === id)?.name || id;
  const sku = (id) => erp.inventory.find((k) => k.skuId === id)?.name?.split(' (')[0] || '';
  $('#ledgerList').innerHTML = erp.transactions.length ? erp.transactions.map((t) => `
    <li class="${t.status}"><span class="badge ${t.kind}">${t.kind}</span>
      <span><b>${esc(name(t.buyer_id))}</b> ${t.sku_id ? `· ${Math.abs(t.quantity)} × ${esc(sku(t.sku_id))}` : ''} · ${esc(t.payment_mode || '')}
        ${t.override_risk ? '<span class="badge WARNING">override</span>' : ''}${t.note ? `<small> ${esc(t.note)}</small>` : ''}
        <small style="display:block">${esc(t.tx_id)} · ${time(t.ts)}${t.invoice_no ? ' · ' + esc(t.invoice_no) : ''}${t.due_date && t.kind === 'DISPATCH' ? ' · due ' + esc(t.due_date) : ''}${t.allocations?.length ? ' · settled ' + t.allocations.map((a) => esc(a.invoice_no)).join(', ') : ''}</small></span>
      <span class="amt">${inr(t.amount)}</span></li>`).join('') : '<p class="empty">No transactions yet today.</p>';
}
function renderWa() {
  const name = (id) => erp.buyers.find((b) => b.id === id)?.name || id;
  $('#waPanel').innerHTML = erp.nudges.length ? erp.nudges.slice(0, 3).map((n) => `
    <div class="wa"><div class="hdr"><span>WhatsApp → ${esc(name(n.buyer_id))} (${esc(n.language)})</span><span class="badge ${n.paid ? 'PAID' : n.delivery_status}">${n.paid ? 'PAID' : esc(n.delivery_status)}</span></div>
      <div class="msg">${esc(n.text)}</div>
      <div class="actions"><a href="${esc(n.wa_link)}" target="_blank" rel="noopener">Open in WhatsApp ↗</a>
        <a href="${esc(n.upi_link)}">UPI intent ↗</a>
        ${n.paid || n.delivery_status === 'CANCELLED' ? '' : `<button class="btn s" data-pay="${esc(n.message_id)}">Simulate buyer paid ${inr(n.amount)}</button>`}</div></div>`).join('')
    : '<p class="empty">Payment reminders appear here when a UPI nudge is sent.</p>';
  const tx = erp.transactions.find((t) => t.kind === 'DISPATCH' && t.invoice);
  if (!tx) { $('#gstPanel').innerHTML = ''; return; }
  const v = tx.invoice, it = v.items[0];
  $('#gstPanel').innerHTML = `<div class="slip"><h3>TAX INVOICE · ${esc(v.seller.name)}</h3>
    <div class="r"><span>GSTIN ${esc(v.seller.gstin)}</span><span>${esc(v.invoiceNo)}</span></div>
    <div class="r"><span>Bill to: ${esc(v.buyer.name)}</span><span>${esc(v.date)}</span></div>
    <div class="r"><span>GSTIN ${esc(v.buyer.gstin || 'Unregistered')}</span><span>${v.dueDate ? 'Due ' + esc(v.dueDate) : ''}</span></div><hr/>
    <div class="r"><span>${esc(it.description)} (HSN ${esc(it.hsn)})</span></div>
    <div class="r"><span>${it.quantity} ${esc(it.unit)} × ${inr(it.rateInclTax)}</span><span>${inr(v.total)}</span></div><hr/>
    <div class="r"><span>Taxable value</span><span>${inr(v.taxableValue)}</span></div>
    ${v.igst ? `<div class="r"><span>IGST ${it.gstRate}% (inter-state)</span><span>${inr(v.igst)}</span></div>`
      : `<div class="r"><span>CGST ${it.gstRate / 2}%</span><span>${inr(v.cgst)}</span></div>
    <div class="r"><span>SGST ${it.gstRate / 2}%</span><span>${inr(v.sgst)}</span></div>`}<hr/>
    <div class="r"><b>Total (${esc(v.paymentMode)})</b><b>${inr(v.total)}</b></div>
    <div class="r"><small>Place of supply ${esc(v.placeOfSupply)} · ${tx.status}</small></div></div>`;
}
function renderDrafts() {
  const d = erp.drafts?.[0];
  if (!d) { $('#drafts').innerHTML = '<p class="empty">No pending order.</p>'; return; }
  $('#drafts').innerHTML = `<div class="draft ${d.status}">
    <div class="line"><b>${esc(d.buyer_name)} · ${d.quantity} ${esc(d.unit)} ${esc(d.sku_name)}</b><span class="badge ${d.status}">${d.status}</span></div>
    <div class="line"><span>Order value ${inr(d.order_value)} · ${esc(d.payment_mode)}</span><span>Stock ${d.available_stock} → ${d.stock_after_dispatch ?? '✗'}</span></div>
    <div class="line"><span>Due ${inr(d.current_due)} → ${inr(d.projected_due)} of ${inr(d.credit_limit)}</span><span class="badge ${d.risk_flag}">${d.risk_flag}</span></div>
    ${d.risk_reasons?.length ? `<small>${esc(d.risk_reasons.join(' · '))}</small>` : ''}
    ${d.suggested_upi_collection ? `<small>Suggested UPI collection: <b>${inr(d.suggested_upi_collection)}</b></small>` : ''}</div>`;
}
function renderBrief(b) {
  if (!b) return;
  lastBrief = b;
  $('#briefPanel').innerHTML = `<div class="card-head"><h2>Owner brief · ${esc(b.date)}</h2></div>
    <div class="kpis">
      <div class="kpi"><span>Revenue</span><b>${inr(b.total_revenue)}</b><small>${b.dispatch_count} dispatches</small></div>
      <div class="kpi"><span>Credit given</span><b>${inr(b.credit_extended)}</b><small>${b.risk_overrides} risk overrides</small></div>
      <div class="kpi"><span>Collected</span><b>${inr(b.payments_collected)}</b><small>${b.upi_nudges_sent} UPI nudges · ${inr(b.upi_nudge_amount)}</small></div>
      <div class="kpi"><span>Receivables</span><b>${inr(b.credit_exposure)}</b><small>${b.reversals} reversals</small></div>
    </div>
    <p class="foot"><b>Top overdue:</b> ${b.top_overdue_buyer ? `${esc(b.top_overdue_buyer.name)} — ${inr(b.top_overdue_buyer.overdue_amount)} overdue, ${b.top_overdue_buyer.overdue_days} d` : '—'} · <b>Overdue total:</b> ${inr(b.overdue_receivables)} · <b>Advances:</b> ${inr(b.advances_held)}</p>
    <p class="foot"><b>Blocked:</b> ${esc(b.blocked_buyers.join(', ') || '—')} · <b>Watch:</b> ${esc(b.warning_buyers.join(', ') || '—')}</p>
    <p class="foot"><b>Reorder now:</b> ${b.low_stock_skus.map((k) => `${esc(k.name)} (${k.stock_qty} ${esc(k.unit)})`).join(', ') || 'none'}</p>`;
}
function render() {
  renderKhata(); renderStock(); renderLedger(); renderWa(); renderDrafts();
}

// ---------------------------------------------------------------- live state via SSE
const es = new EventSource('/api/events');
es.addEventListener('state', (ev) => {
  const { changes, state } = JSON.parse(ev.data);
  prevErp = erp; erp = state;
  const first = changes.some((c) => c.reason === 'init');
  if (first) {
    traceCards.clear(); $('#trace').innerHTML = ''; toolCount = 0;
    [...state.toolEvents].reverse().forEach(traceFill);
  }
  for (const c of changes) {
    if (c.reason === 'tool' && !first) traceFill(c.detail);
    if (c.reason === 'brief') { renderBrief(c.detail); }
    if (c.reason === 'nudge') toast(`WhatsApp UPI link ready for ${state.buyers.find((b) => b.id === c.detail.buyer_id)?.name}`);
    if (c.reason === 'dispatch' && c.detail.low_stock_alert) toast(`Low stock: ${c.detail.sku_name} → ${c.detail.remaining_stock} ${c.detail.unit}`, true);
    if (c.reason === 'reset') { traceCards.clear(); $('#trace').innerHTML = ''; toolCount = 0; $('#briefPanel').innerHTML = '<p class="empty">Brief cleared.</p>'; }
  }
  const lat = state.latency;
  if (changes.some((c) => ['dispatch', 'payment', 'reversal', 'nudge', 'brief', 'cancellation'].includes(c.reason))) pingZone('zone3');
  if (lat?.count) $('#latStats').textContent = `p50 ${lat.p50} · p90 ${lat.p90} ms · n=${lat.count}`;
  render();
});
es.onerror = () => setConn(live ? 'error' : '', live ? 'State stream lost' : $('#connText').textContent);

// ---------------------------------------------------------------- mobile zone switcher
const zones = { zone1: $('.zone1'), zone2: $('.zone2'), zone3: $('.zone3') };
let activeZone = 'zone1';
function showZone(z) {
  activeZone = z;
  for (const [k, el] of Object.entries(zones)) el.classList.toggle('zone-active', k === z);
  document.querySelectorAll('.zone-nav button').forEach((b) => {
    b.classList.toggle('active', b.dataset.zone === z);
    if (b.dataset.zone === z) b.querySelector('.ping')?.setAttribute('hidden', '');
  });
}
function pingZone(z) { if (z !== activeZone) document.querySelector(`.zone-nav [data-zone="${z}"] .ping`)?.removeAttribute('hidden'); }
document.querySelectorAll('.zone-nav button').forEach((b) => b.addEventListener('click', () => showZone(b.dataset.zone)));
showZone('zone1');

// ---------------------------------------------------------------- tabs
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
  document.querySelectorAll('.tabpanel').forEach((p) => (p.hidden = p.dataset.panel !== t.dataset.tab));
}));

// ---------------------------------------------------------------- offline console
async function callTool(name, args) {
  const r = await fetch(`/api/tools/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) }).then((x) => x.json());
  return r.response;
}
const SCENARIOS = {
  eval: () => callTool('evaluate_credit_and_stock', { buyer_name: 'Gupta ji', sku_query: 'sarso tel', quantity: 50, unit: 'peti', payment_mode: 'credit' }),
  commit: async () => {
    await callTool('commit_khata_dispatch', { buyer_name: 'Gupta Stores', sku_query: 'mustard oil', quantity: 20, payment_mode: 'credit', override_risk: true });
    await callTool('send_whatsapp_upi_nudge', { buyer_name: 'Gupta Stores', amount: 20000 });
  },
  pay: async () => {
    const n = erp.nudges.find((x) => !x.paid && x.delivery_status !== 'CANCELLED');
    if (!n) return toast('No unpaid UPI link — run ② first.', true);
    await fetch(`/api/nudges/${n.message_id}/pay`, { method: 'POST' });
  },
  blocked: () => callTool('commit_khata_dispatch', { buyer_name: 'Sharma ji', sku_query: 'cheeni', quantity: 2, payment_mode: 'credit', override_risk: true }),
  undo: () => callTool('reverse_dispatch', { reason: 'MERCHANT_CORRECTION' }),
  brief: async () => { await callTool('get_daily_executive_brief', {}); document.querySelector('[data-tab="brief"]').click(); },
};
document.querySelectorAll('[data-scn]').forEach((b) => b.addEventListener('click', () => SCENARIOS[b.dataset.scn]()));
$('#manualForm').addEventListener('click', async (e) => {
  const act = e.target.dataset?.act;
  if (!act) return;
  e.preventDefault();
  const f = new FormData($('#manualForm'));
  const args = Object.fromEntries([...f.entries()].filter(([, v]) => v !== ''));
  args.quantity = Number(args.quantity);
  args.override_risk = f.get('override_risk') === 'on';
  const res = await callTool(act, args);
  if (res.error) toast(`${res.status}: ${res.error}`, true);
});
document.addEventListener('click', async (e) => {
  const id = e.target.dataset?.pay;
  if (id) await fetch(`/api/nudges/${id}/pay`, { method: 'POST' });
});
$('#resetBtn').addEventListener('click', async () => {
  if (!confirm('Reset khata, stock and ledger to seed data?')) return;
  await fetch('/api/reset', { method: 'POST' });
  toast('Seed data restored');
});
