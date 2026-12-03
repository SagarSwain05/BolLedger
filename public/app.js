// BolLedger Command Center — client session controller & telemetry engine.
import { AudioEngine, drawScope } from './audio.js';
import { detectLanguage, tagEntities } from './lang.js';
import { qrSvg } from './qr.js';
import { micState, requestMic, micHelp, classify, onMicStateChange } from './micHelp.js';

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

// ---------------------------------------------------------------- profile (set on /start; optional)
const PROFILE_STORE = 'bolledger.profile';
const loadProfile = () => { try { return JSON.parse(localStorage.getItem(PROFILE_STORE) || '{}'); } catch { return {}; } };
const saveProfile = (p) => { try { localStorage.setItem(PROFILE_STORE, JSON.stringify({ ...loadProfile(), ...p })); } catch {} };
const profile = loadProfile();

// ---------------------------------------------------------------- config
const cfg = await fetch('/api/config').then((r) => r.json());
$('#merchantName').textContent = cfg.merchant.name;
$('#profileName').textContent = profile.name ? `${profile.name}${profile.counter ? ' · ' + profile.counter : ''}` : 'Demo counter';

// ---------------------------------------------------------------- bring-your-own Gemini key (browser-only storage)
const KEY_STORE = 'bolledger.geminiKey';
const loadKey = () => { try { return localStorage.getItem(KEY_STORE) || ''; } catch { return ''; } };
const saveKey = (k) => { try { k ? localStorage.setItem(KEY_STORE, k) : localStorage.removeItem(KEY_STORE); } catch {} };
function renderKeyMode() {
  const own = !!loadKey();
  $('#keyMode').textContent = own ? 'Your key' : cfg.sharedKeyAvailable ? 'Demo key' : 'Add key';
  $('#keyBtn').classList.toggle('attention', !own && !cfg.sharedKeyAvailable);
}
function openKeyDialog(msg) {
  $('#keyInput').value = loadKey();
  $('#keyMsg').textContent = msg || '';
  $('#sharedNote').textContent = cfg.sharedKeyAvailable
    ? `Without your own key, a shared demo key is used (sessions limited to ${cfg.limits.sharedSessionMinutes} min, a few at a time).`
    : 'This deployment has no shared key, so a personal key is required for live voice.';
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

// ---------------------------------------------------------------- voice state machine
// idle → connecting → listening ⇄ user (speaking) → thinking → agent (speaking) → listening …  (+ barge flash)
let mode = profile.mode === 'ptt' ? 'ptt' : 'auto';
let lang = profile.lang || 'auto';
let ready = false, micOn = false, pttHeld = false, bargeCount = 0;
const pending = []; // audio frames / control messages captured before Gemini is ready (≈3 s max)
const ORB_LABEL = {
  idle: () => (mode === 'ptt' ? 'Hold the mic (or Space) to talk' : 'Tap to start your shift'),
  connecting: () => 'Connecting to Gemini…',
  listening: () => (mode === 'ptt' ? 'Ready: hold to talk' : 'Listening. Bolo…'),
  user: () => 'Hearing you…',
  pttHold: () => 'Talking… release to send',
  thinking: () => 'Thinking…',
  tool: () => 'Checking khata & stock…',
  agent: () => 'Speaking. Interrupt any time',
  barge: () => 'Stopped. Go ahead',
};
let orbState = 'idle';
function setOrb(state) {
  orbState = state;
  $('#micBtn').dataset.state = state;
  $('#orbState').textContent = ORB_LABEL[state]();
}
const idleState = () => (ready || live ? 'listening' : 'idle');

// ---------------------------------------------------------------- local VAD, meter, latency stopwatch
// t0 = end of the merchant's speech (last voiced 20 ms frame, or PTT release); t1 = first model audio chunk.
const vad = { floor: 0.006, speaking: false, voicedRun: 0, silentRun: 0, lastVoiceAt: 0, speechDb: null };
let awaitingReply = false, speechEndAt = 0, turnAudioStarted = false;
let bargeOnsetAt = 0, duckTimer = null, lastRms = 0;

function sendRaw(data) {
  if (!ws || ws.readyState !== 1) return;
  if (!ready) { pending.push(data); if (pending.length > 160) pending.shift(); return; }
  while (pending.length) ws.send(pending.shift());
  ws.send(data);
}
const sendCtl = (obj) => sendRaw(JSON.stringify(obj));

function onMicFrame({ pcm, rms }) {
  lastRms = rms;
  if (live && (mode === 'auto' || pttHeld)) sendRaw(pcm);
  const now = performance.now();
  if (!vad.speaking) vad.floor = vad.floor * 0.97 + Math.min(rms, 0.05) * 0.03;
  const thr = Math.max(0.012, vad.floor * 2.8);
  const voiced = rms > thr;
  if (voiced) {
    vad.voicedRun++; vad.silentRun = 0; vad.lastVoiceAt = now;
    if (!vad.speaking && vad.voicedRun >= 3) {
      vad.speaking = true;
      if (mode === 'auto' && live) {
        awaitingReply = false;
        if (audio.isPlaying) localBargeIn(now); else setOrb('user');
      }
    }
  } else {
    vad.voicedRun = 0; vad.silentRun++;
    if (vad.speaking && vad.silentRun >= 12) { // 240 ms of silence = local end-of-speech
      vad.speaking = false;
      if (mode === 'auto' && live) {
        speechEndAt = vad.lastVoiceAt; awaitingReply = true; turnAudioStarted = false;
        setOrb('thinking'); audio.cue('heard'); // instant feedback: the gap never feels dead
      }
    }
  }
  meter(rms, voiced);
}

let meterAt = 0;
function meter(rms, voiced) {
  const db = 20 * Math.log10(Math.max(rms, 1e-5));
  // Echo cancellation can drive the floor to digital silence; a real mic never goes below ~-70 dBFS.
  const floorDb = Math.max(-70, 20 * Math.log10(Math.max(vad.floor, 1e-5)));
  if (vad.speaking && voiced) vad.speechDb = vad.speechDb == null ? db : vad.speechDb * 0.9 + db * 0.1;
  const now = performance.now();
  if (now - meterAt < 90) return;
  meterAt = now;
  const pct = (x) => Math.max(0, Math.min(100, ((x + 70) / 70) * 100)); // -70..0 dBFS
  $('#meterFill').style.width = `${pct(db)}%`;
  $('#meterFill').classList.toggle('hot', vad.speaking);
  $('#floorMark').style.left = `${pct(floorDb)}%`;
  $('#dbVal').textContent = `${Math.round(db)} dB`;
  if (vad.speechDb != null && vad.speaking && voiced) { // SNR / confidence describe the merchant's speech, so only update while they talk
    const snr = Math.max(0, vad.speechDb - floorDb);
    const conf = Math.round(100 / (1 + Math.exp(-(snr - 8) / 3))); // heuristic: ~50% at 8 dB SNR
    $('#snrVal').textContent = `${Math.round(snr)} dB`;
    $('#confVal').textContent = `${conf}%`;
    $('#confVal').className = conf >= 70 ? 'good' : conf >= 40 ? 'fair' : 'poor';
    const cl = $('#clarity'); cl.hidden = false;
    cl.className = `clarity ${$('#confVal').className}`;
    cl.textContent = conf >= 70 ? `🎯 Voice clear (${conf}%)` : conf >= 40 ? `🙂 Voice OK (${conf}%). Speak a little closer` : `📢 Too noisy (${conf}%). Try push-to-talk`;
  }
}

// Orb pulses with whoever is talking: the merchant's mic level, or the agent's output level.
(function pulse() {
  const lvl = orbState === 'agent' ? audio.outLevel() * 7 : lastRms * 9;
  $('#micBtn').style.setProperty('--lvl', Math.min(1, lvl).toFixed(3));
  requestAnimationFrame(pulse);
})();

function localBargeIn(now) {
  bargeOnsetAt = now;
  setOrb('barge');
  if (!$('#duckToggle').checked) return;
  audio.duck(0.12); // instant perceived stop; Gemini's `interrupted` then flushes the buffer
  clearTimeout(duckTimer);
  duckTimer = setTimeout(() => audio.duck(1), 1200); // false alarm (noise) -> restore volume
}
function flashBarge() {
  bargeCount++;
  $('#bargeCount').textContent = bargeCount;
  const b = $('#bargeBadge');
  b.hidden = false; b.classList.remove('flash'); void b.offsetWidth; b.classList.add('flash');
  clearTimeout(flashBarge.t); flashBarge.t = setTimeout(() => (b.hidden = true), 1400);
  setOrb('barge');
  setTimeout(() => orbState === 'barge' && setOrb(mode === 'ptt' && pttHeld ? 'pttHold' : 'user'), 700);
}

function recordLatency(ms) {
  ms = Math.round(ms);
  $('#latValue').textContent = ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`;
  $('#tLat').textContent = `${ms} ms`;
  const b = $('#latBadge');
  b.classList.toggle('slow', ms > 2500);
  b.classList.remove('glow'); void b.offsetWidth; b.classList.add('glow');
  ws?.readyState === 1 && ws.send(JSON.stringify({ type: 'latency', ms }));
}

audio.on('playStart', () => setOrb('agent'));
audio.on('playEnd', () => { if (orbState === 'agent') setOrb(idleState()); });
audio.on('cleared', (t) => {
  if (bargeOnsetAt) { $('#tBarge').textContent = `${Math.round(t - bargeOnsetAt)} ms`; bargeOnsetAt = 0; }
  clearTimeout(duckTimer);
  setTimeout(() => audio.duck(1), 50);
});

// ---------------------------------------------------------------- transcript
let userBubble = null, agentBubble = null;
const clean = (t) => t.replace(/<[^>]*>?/g, '').replace(/\s{2,}/g, ' ');
function bubble(kind, text = '') {
  const tr = $('#transcript');
  tr.querySelector('.empty')?.remove();
  const el = document.createElement('div');
  el.className = `bubble ${kind}`;
  el.innerHTML = `<span class="who">${kind === 'user' ? 'Merchant' : kind === 'agent' ? 'BolLedger' : ''}</span><span class="txt"></span>`;
  el.dataset.raw = text;
  el.querySelector('.txt').innerHTML = tagEntities(clean(text), erp);
  tr.append(el);
  while (tr.children.length > 80) tr.firstChild.remove();
  tr.scrollTop = tr.scrollHeight;
  return el;
}
function appendTo(el, text) {
  el.dataset.raw += text;
  el.querySelector('.txt').innerHTML = tagEntities(clean(el.dataset.raw), erp);
  $('#transcript').scrollTop = $('#transcript').scrollHeight;
}
function sys(text) { bubble('sys', text); }
function onInputTranscript(text) {
  if (!userBubble) { agentBubble = null; userBubble = bubble('user'); }
  appendTo(userBubble, text);
  const l = detectLanguage(userBubble.dataset.raw);
  if (l) $('#tLang').textContent = l;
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
    sock.onerror = () => reject(new Error('Could not open the live connection'));
    sock.onclose = () => { if (ws === sock) { ws = null; ready = false; if (live) stopLive('Connection closed'); else setOrb('idle'); } };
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

const WARN_STATUSES = new Set(['RISK_WARNING', 'CREDIT_BLOCKED', 'INSUFFICIENT_STOCK', 'REQUIRES_CONFIRMATION']);
function onEvent(m) {
  switch (m.type) {
    case 'hello': sessionId = m.sessionId; break;
    case 'status':
      if (m.state === 'ready') {
        ready = true;
        if (pending.length) sendRaw(pending.shift());
        setConn('ready', `Live · ${m.keyMode === 'own' ? 'your key' : 'demo key'} · ${m.mode === 'ptt' ? 'push-to-talk' : 'hands-free'}`);
        if (!pttHeld) setOrb('listening');
        audio.cue('listen');
        sys(m.mode === 'ptt' ? 'Connected. Hold the mic (or Space) and speak.' : 'Connected. Bolo! Speak naturally and interrupt any time.');
      } else if (m.state === 'connecting') { setConn('connecting', 'Connecting…'); setOrb('connecting'); }
      else if (m.state === 'resuming') { setConn('resuming', 'Resuming…'); sys(m.detail); }
      else if (m.state === 'go_away') sys('Gemini is rotating the connection; the session will resume automatically.');
      else if (m.state === 'closed') { ready = false; setConn('', 'Closed'); }
      break;
    case 'error':
      setConn('error', 'Error'); toast(m.message, true); sys(`⚠ ${m.message}`); audio.cue('error');
      if (['NEED_API_KEY', 'BAD_KEY', 'SHARED_KEY_BUSY'].includes(m.code)) { stopLive(); openKeyDialog(m.message); }
      if (['SESSION_TIME_LIMIT', 'TOO_MANY_SESSIONS', 'SERVER_RESTART'].includes(m.code)) stopLive(m.code === 'SERVER_RESTART' ? 'Server restarting' : 'Session ended');
      break;
    case 'input_transcript': onInputTranscript(m.text); break;
    case 'output_transcript': onOutputTranscript(m.text); break;
    case 'interrupted':
      audio.clear();
      if (agentBubble) agentBubble.classList.add('interrupted');
      agentBubble = null;
      flashBarge();
      break;
    case 'turn_complete': agentBubble = null; userBubble = null; if (!audio.isPlaying && orbState !== 'user') setOrb(idleState()); break;
    case 'tool_call': traceStart(m.id, m.name, m.args); if (orbState === 'thinking' || orbState === 'user') setOrb('tool'); break;
    case 'tool_result':
      if (m.event.status === 'COMMITTED' || m.event.status === 'RECORDED') audio.cue('commit');
      else if (WARN_STATUSES.has(m.event.status)) audio.cue('warn');
      break;
    case 'tool_cancelled': traceCancelled(m.id, m.rolledBack); break;
    case 'usage': renderUsage(m.usage); break;
    default:
  }
}

/** Open the Gemini session (no mic). Returns false if a key is needed. */
async function openSession() {
  if (!cfg.sharedKeyAvailable && !loadKey()) { openKeyDialog('Add a key to start a live session.'); return false; }
  if (ws && ws.readyState === 1) return true;
  ready = false; pending.length = 0;
  setOrb('connecting');
  await audio.initPlayback();
  ws = await connectWs();
  ws.send(JSON.stringify({ type: 'start', apiKey: loadKey() || undefined, mode, lang }));
  return true;
}
async function startLive() {
  if (!cfg.sharedKeyAvailable && !loadKey()) return openKeyDialog('Add a key to start a live session.');
  // 1) Microphone first, straight from the tap (no network wait before the browser prompt).
  if (!micOn) {
    try {
      await audio.startMic(onMicFrame);
      micOn = true; applyAcousticControls(); $('.meter').classList.add('on'); setMicBlocked(false);
    } catch (e) {
      setOrb('idle');
      showMicHelp(classify(e));
      return;
    }
  }
  // 2) Then connect to Gemini.
  try {
    if (!(await openSession())) { if (micOn) { audio.stopMic(); micOn = false; } return; }
    live = true;
    $('#micBtn').setAttribute('aria-pressed', 'true');
    $('#endBtn').hidden = false;
    $('#micHint').textContent = mode === 'ptt' ? 'Push-to-talk: hold while speaking. Best on very loud floors.' : 'Hands-free: just speak. Tap the orb or "End shift" to stop.';
    if (ready) setOrb('listening');
  } catch (e) {
    toast(e.message || 'Could not connect. Check your internet and try again.', true);
    stopLive();
  }
}

// ---------------------------------------------------------------- microphone permission UX
// Asked once when the page opens (with a clear reason), and explained step-by-step if it is blocked.
let micDialogKind = null;
function setMicBlocked(on) { $('#micBlocked').hidden = !on; }
function showMicHelp(kind) {
  const h = micHelp(kind);
  micDialogKind = kind;
  $('#micTitle').textContent = h.title;
  $('#micBody').innerHTML = h.html;
  $('#micPrimary').textContent = h.primary;
  const link = $('#micLink');
  link.hidden = !['inapp', 'unsupported'].includes(kind);
  link.value = location.origin + '/app';
  setMicBlocked(['denied', 'inapp', 'unsupported', 'notfound', 'busy'].includes(kind));
  if (!$('#micDialog').open) $('#micDialog').showModal();
}
$('#micPrimary').addEventListener('click', async () => {
  if (['inapp', 'unsupported'].includes(micDialogKind)) {
    const link = $('#micLink');
    try { await navigator.clipboard.writeText(link.value); toast('Link copied. Paste it into Chrome or Safari.'); }
    catch { link.select(); document.execCommand?.('copy'); toast('Copy the link shown and open it in Chrome or Safari.'); }
    return;
  }
  try {
    await requestMic(); // inside the tap → the browser shows its own "Allow microphone?" prompt
    $('#micDialog').close();
    setMicBlocked(false);
    try { sessionStorage.setItem('bl.micAsked', '1'); } catch {}
    toast('Microphone ready ✓ Tap the mic to start.');
    audio.cue('listen');
  } catch (e) {
    showMicHelp(classify(e)); // denied / busy / not found → show the fix for this device
  }
});
$('#micLater').addEventListener('click', () => { $('#micDialog').close(); try { sessionStorage.setItem('bl.micAsked', '1'); } catch {} });
$('#micType').addEventListener('click', () => { $('#micDialog').close(); showZone('zone1'); $('#textInput').focus(); });
$('#micBlocked').addEventListener('click', async () => showMicHelp((await micState()) === 'granted' ? 'other' : await micState()));
onMicStateChange((st) => { if (st === 'granted') { setMicBlocked(false); if ($('#micDialog').open && micDialogKind === 'denied') { $('#micDialog').close(); toast('Microphone allowed ✓ Tap the mic to start.'); } } else if (st === 'denied') setMicBlocked(true); });
(async () => {
  const st = await micState();
  if (st === 'granted') return;
  if (['denied', 'inapp', 'unsupported'].includes(st)) setMicBlocked(true);
  let asked = false; try { asked = sessionStorage.getItem('bl.micAsked') === '1'; } catch {}
  if (asked || new URLSearchParams(location.search).has('autostart')) return;
  // Open the ask on page load (after the first paint) so the merchant is ready before the first order.
  setTimeout(() => showMicHelp(st === 'unknown' ? 'prompt' : st), 600);
})();
function stopLive(reason) {
  live = false; ready = false; pttHeld = false; pending.length = 0;
  try { ws?.send(JSON.stringify({ type: 'audio_end' })); ws?.send(JSON.stringify({ type: 'stop' })); } catch {}
  ws?.close(); ws = null;
  if (micOn) { audio.stopMic(); micOn = false; $('.meter').classList.remove('on'); }
  if (camStream) stopCamera();
  audio.clear();
  $('#micBtn').setAttribute('aria-pressed', 'false');
  $('#endBtn').hidden = true;
  $('#micHint').textContent = 'Speak Hinglish, Odia-English or Hindi · interrupt any time';
  setOrb('idle');
  setConn('', reason || 'Offline');
}
const restartLive = () => { const was = live; stopLive(); if (was) setTimeout(startLive, 250); };

// Hands-free: tap toggles the shift. Push-to-talk: hold the orb or Space.
const orb = $('#micBtn');
orb.addEventListener('click', () => { if (mode === 'auto') (live ? stopLive() : startLive()); });
orb.addEventListener('pointerdown', (e) => { if (mode === 'ptt') { e.preventDefault(); orb.setPointerCapture?.(e.pointerId); pttDown(); } });
for (const ev of ['pointerup', 'pointercancel']) orb.addEventListener(ev, () => mode === 'ptt' && pttUp());
const typing = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
document.addEventListener('keydown', (e) => { if (mode === 'ptt' && e.code === 'Space' && !e.repeat && !typing(e)) { e.preventDefault(); pttDown(); } });
document.addEventListener('keyup', (e) => { if (mode === 'ptt' && e.code === 'Space' && !typing(e)) { e.preventDefault(); pttUp(); } });
async function pttDown() {
  if (pttHeld) return;
  pttHeld = true;
  if (!live) await startLive();
  if (!pttHeld) return; // released while connecting
  if (audio.isPlaying) { bargeOnsetAt = performance.now(); audio.clear(); flashBarge(); }
  sendCtl({ type: 'activity_start' });
  setOrb('pttHold');
}
function pttUp() {
  if (!pttHeld) return;
  pttHeld = false;
  sendCtl({ type: 'activity_end' });
  speechEndAt = performance.now(); awaitingReply = true; turnAudioStarted = false;
  setOrb('thinking'); audio.cue('heard');
}
$('#endBtn').addEventListener('click', () => stopLive('Shift ended'));
// Simple view by default; "Show technical details" (More menu) reveals meters, telemetry, JSON and the console.
function setTech(on) { document.body.classList.toggle('simple', !on); $('#techToggle').checked = on; }
setTech(!!profile.tech);
$('#techToggle').addEventListener('change', (e) => { setTech(e.target.checked); saveProfile({ tech: e.target.checked }); });
const menu = $('#moreMenu');
document.addEventListener('click', (e) => { if (menu.open && !menu.contains(e.target)) menu.open = false; });
menu.querySelectorAll('button, a').forEach((el) => el.addEventListener('click', () => (menu.open = false)));

// Kiosk / testing: /app?autostart starts the shift on load (e.g. a mounted counter tablet).
if (new URLSearchParams(location.search).has('autostart')) startLive();

// Mode + reply language (persisted; a live session reconnects with the new setup)
function renderMode() {
  document.querySelectorAll('.mode-switch [data-mode]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === mode)));
  if (!live) setOrb('idle');
}
document.querySelectorAll('.mode-switch [data-mode]').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.mode === mode) return;
  mode = b.dataset.mode; saveProfile({ mode }); renderMode();
  if (live || ws) restartLive();
  toast(mode === 'ptt' ? 'Push-to-talk: hold the orb or Space while speaking.' : 'Hands-free: just speak.');
}));
$('#langSelect').value = lang;
$('#langSelect').addEventListener('change', (e) => { lang = e.target.value; saveProfile({ lang }); if (live || ws) restartLive(); });
renderMode();

// Typed turns and "Try saying" pills go to the same live session (the agent answers out loud).
function waitReady(ms = 10000) {
  return new Promise((res, rej) => {
    const t0 = performance.now();
    (function poll() { if (ready) return res(); if (!ws || performance.now() - t0 > ms) return rej(new Error('Gemini did not connect.')); setTimeout(poll, 50); })();
  });
}
async function sendTurn(text) {
  try {
    if (!(await openSession())) return;
    await waitReady();
  } catch (e) { toast(e.message, true); return; }
  agentBubble = null; userBubble = bubble('user', text); userBubble = null;
  $('#tLang').textContent = detectLanguage(text) || '—';
  if (audio.isPlaying) { audio.clear(); flashBarge(); }
  speechEndAt = performance.now(); awaitingReply = true; turnAudioStarted = false;
  setOrb('thinking');
  ws.send(JSON.stringify({ type: 'text', text }));
}
$('#textForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#textInput').value.trim();
  if (!text) return;
  $('#textInput').value = '';
  sendTurn(text);
});
document.querySelectorAll('.try[data-say]').forEach((b) => b.addEventListener('click', () => sendTurn(b.dataset.say)));

function applyAcousticControls() {
  audio.setGate($('#gateToggle').checked, Number($('#gateLevel').value) / 1000);
  const n = Number($('#noiseLevel').value) / 100;
  audio.setNoise(n);
  $('#noiseVal').textContent = n ? `${Math.round(n * 100)}%` : 'off';
}
for (const id of ['#gateToggle', '#gateLevel', '#noiseLevel']) $(id).addEventListener('input', applyAcousticControls);
$('#cuesToggle').checked = profile.cues !== false;
audio.cuesMuted = !$('#cuesToggle').checked;
$('#cuesToggle').addEventListener('change', (e) => { audio.cuesMuted = !e.target.checked; saveProfile({ cues: e.target.checked }); });

drawScope($('#scope'), () => [audio.micAnalyser, audio.outAnalyser], ['#10b981', '#6366f1']);

// ---------------------------------------------------------------- cost & time saved
// AI cost from Gemini usageMetadata (prices from server config) vs. the manual baseline (config).
const PRICE = { ...cfg.pricing, fx: cfg.pricing.usdInr };
let aiInr = 0, tokens = 0;
function renderUsage(u) {
  const pick = (details, mod) => (details || []).filter((d) => d.modality === mod).reduce((a, d) => a + (d.tokenCount || 0), 0);
  const inA = pick(u.promptTokensDetails, 'AUDIO'), outA = pick(u.responseTokensDetails, 'AUDIO');
  const inT = (u.promptTokenCount || 0) - inA, outT = (u.responseTokenCount || 0) - outA;
  aiInr = ((inA * PRICE.inAudio + outA * PRICE.outAudio + inT * PRICE.inText + outT * PRICE.outText) / 1e6) * PRICE.fx;
  tokens = u.totalTokenCount || 0;
  renderValue();
}
function voiceActions() {
  return (erp?.transactions || []).filter((t) => ['DISPATCH', 'PAYMENT'].includes(t.kind) && String(t.session_id || '').startsWith('SES')).length
    + (erp?.nudges || []).filter((n) => n.tool_call_id && !/^(console|upi)-/.test(n.tool_call_id)).length;
}
function renderValue() {
  const n = voiceActions(), e = cfg.economics;
  const saved = n * e.manualMinutesPerTxn;
  $('#valueText').textContent = n ? `₹${aiInr.toFixed(2)} AI · ${saved} min saved` : `₹${aiInr.toFixed(2)} AI cost`;
  $('#valuePill').hidden = !n;
  if (n) $('#valuePillText').textContent = `${(aiInr / n).toFixed(2)}/action · ${saved} min saved`;
  if (!$('#valueDialog').open) return;
  const perTxn = n ? aiInr / n : 0;
  const monthlyAi = perTxn * 40 * 30;
  const margin = monthlyAi ? Math.max(0, (e.seatPricePerMonth - monthlyAi) / e.seatPricePerMonth) : null;
  $('#valueKpis').innerHTML = `
    <div class="kpi"><span>AI cost this session</span><b>₹${aiInr.toFixed(2)}</b><small>${tokens.toLocaleString()} tokens</small></div>
    <div class="kpi"><span>Voice actions</span><b>${n}</b><small>dispatches, payments, UPI nudges</small></div>
    <div class="kpi"><span>Cost per action</span><b>${n ? '₹' + perTxn.toFixed(2) : '—'}</b><small>vs ₹${e.manualCostPerTxn} manual</small></div>
    <div class="kpi"><span>Time saved</span><b>${saved} min</b><small>${e.manualMinutesPerTxn} min manual lookup per action</small></div>
    <div class="kpi"><span>Est. AI cost / seat / month</span><b>${n ? '₹' + Math.round(monthlyAi) : '—'}</b><small>at 40 actions/day</small></div>
    <div class="kpi"><span>Cheaper than manual</span><b>${n ? Math.round((1 - perTxn / e.manualCostPerTxn) * 100) + '%' : '—'}</b><small>per action</small></div>
    <div class="kpi"><span>Gross margin at ₹${e.seatPricePerMonth}</span><b>${margin == null ? '—' : Math.round(margin * 100) + '%'}</b><small>SaaS seat price</small></div>`;
  $('#valueNote').textContent = 'AI cost uses the token counts Gemini reports and the per-token prices set on the server (PRICE_*). Manual baselines (minutes and ₹ per lookup) are configurable assumptions, not measurements.';
}
$('#valueBtn').addEventListener('click', () => { $('#valueDialog').showModal(); renderValue(); });
$('#valuePill').addEventListener('click', () => { $('#valueDialog').showModal(); renderValue(); });
$('#valueClose').addEventListener('click', () => $('#valueDialog').close());

// ---------------------------------------------------------------- activity feed (Zone 2)
// Plain-language summary first (for the merchant); tool name, status, timing and JSON in "Details" (technical view).
const TOOL_LABEL = {
  evaluate_credit_and_stock: 'Credit + stock check', commit_khata_dispatch: 'Dispatch + khata entry',
  send_whatsapp_upi_nudge: 'WhatsApp payment link', get_daily_executive_brief: 'Daily summary',
  record_payment: 'Payment received', reverse_dispatch: 'Undo dispatch', get_buyer_khata: 'Khata lookup', get_stock: 'Stock lookup', place_restock_order: 'Restock order',
};
const RUNNING = {
  evaluate_credit_and_stock: 'Checking stock and credit…', commit_khata_dispatch: 'Writing it in the khata…',
  send_whatsapp_upi_nudge: 'Preparing the WhatsApp link…', get_daily_executive_brief: 'Preparing today\'s summary…',
  record_payment: 'Recording the payment…', reverse_dispatch: 'Undoing the entry…', get_buyer_khata: 'Opening the khata…', get_stock: 'Checking stock…',
  place_restock_order: 'Placing the restock order…',
};
function toneOf(status) {
  if (['OK', 'COMMITTED', 'SENT', 'RECORDED', 'REVERSED', 'PLACED'].includes(status)) return 'ok';
  if (['RISK_WARNING', 'PRICE_BELOW_FLOOR', 'REQUIRES_CONFIRMATION', 'CONFIRMATION_NOT_HEARD', 'EVALUATE_FIRST', 'AMBIGUOUS_BUYER', 'AMBIGUOUS_SKU', 'FRACTIONAL_QUANTITY'].includes(status)) return 'warn';
  return 'bad';
}
const short = (sku) => String(sku || '').split(' (')[0];
/** One sentence a merchant understands, built only from the tool's own result. */
function summarize(name, status, r, a) {
  const q = `${r.quantity ?? a.quantity ?? ''} ${r.unit ?? a.unit ?? ''}`.trim();
  switch (status) {
    case 'BUYER_NOT_FOUND': return `❓ Couldn't find a buyer called "${a.buyer_name ?? a.buyer_id}"`;
    case 'SKU_NOT_FOUND': return `❓ Couldn't find a product called "${a.sku_query ?? a.sku_id}"`;
    case 'AMBIGUOUS_BUYER': case 'AMBIGUOUS_SKU': return `❓ More than one match: ${(r.candidates || []).join(', ')}. Asked which one.`;
    case 'INSUFFICIENT_STOCK': return `📦 Not enough stock: only ${r.available_stock} available`;
    case 'CREDIT_BLOCKED': return `⛔ No credit for this buyer: ₹${Number(r.current_due || 0).toLocaleString('en-IN')} due, ${r.overdue_days ?? '?'} days overdue. Cash or UPI only.`;
    case 'REQUIRES_CONFIRMATION': case 'CONFIRMATION_NOT_HEARD': case 'EVALUATE_FIRST': return '✋ Waiting for you to confirm before giving credit';
    case 'PRICE_BELOW_FLOOR': return `💸 Rate ${inr(r.price_check?.quoted_rate)} is below the minimum ${inr(r.price_check?.floor_rate)}. Asked you to confirm.`;
    case 'NOTHING_TO_ORDER': return '✅ Stock is healthy. Nothing to reorder.';
    case 'UNIT_MISMATCH': case 'FRACTIONAL_QUANTITY': case 'INVALID_QUANTITY': case 'INVALID_AMOUNT': return `❓ ${r.error}`;
    default:
  }
  switch (name) {
    case 'evaluate_credit_and_stock':
      if (status === 'RISK_WARNING') return `⚠️ Credit risk: ${r.buyer_name} owes ${inr(r.current_due)}, ${r.overdue_days} days overdue (limit ${inr(r.credit_limit)}). Asked you before sending ${q} ${short(r.sku_name)}${r.split_option?.credit_qty ? `; offered ${r.split_option.credit_qty} on credit + ${r.split_option.pay_now_qty} paid now` : ''}.`;
      if (status === 'BLOCKED') return `⛔ ${r.buyer_name} is blocked for credit: ${inr(r.current_due)} due, ${r.overdue_days} days overdue`;
      return `✅ ${q} ${short(r.sku_name)} for ${r.buyer_name}: in stock (${r.available_stock}), credit OK · ${inr(r.order_value)}`;
    case 'commit_khata_dispatch':
      if (r.duplicate) return '↩️ Already recorded. Not entered twice.';
      return `🚚 Sent ${q} ${short(r.sku_name)} to ${r.buyer_name} · ${inr(r.order_value)} ${r.payment_mode === 'credit' ? `on khata (due ${r.due_date})` : `paid by ${r.payment_mode}`}${r.below_floor_rate ? ` · special rate ${inr(r.unit_price)}` : ''} · stock now ${r.remaining_stock}${r.low_stock_alert ? ' ⚠️ low' : ''}`;
    case 'place_restock_order': return `🛒 Restock order ${r.po_id}: ${(r.items || []).map((i) => `${short(i.sku_name)} × ${i.qty}`).join(', ')} · est. ${inr(r.total)}`;
    case 'send_whatsapp_upi_nudge': return `💬 WhatsApp payment link for ${inr(r.amount)} sent to ${r.buyer_name}`;
    case 'record_payment': return `💰 ${inr(r.amount)} received from ${r.buyer_name} · due now ${inr(r.updated_due)}${r.kept_as_advance ? ` · ${inr(r.kept_as_advance)} kept as advance` : ''}`;
    case 'reverse_dispatch': return `↶ Undone: ${r.quantity_restored} ${short(r.sku_name)} back in stock for ${r.buyer_name}`;
    case 'get_daily_executive_brief': return `📊 Today's summary: sales ${inr(r.total_revenue)}, credit given ${inr(r.credit_extended)}, collected ${inr(r.payments_collected)}`;
    case 'get_buyer_khata': return `📒 ${r.buyer_name}: ${inr(r.current_due)} due${r.overdue_days ? `, ${r.overdue_days} days overdue` : ''}`;
    case 'get_stock': return `📦 Stock checked${r.low_stock_skus?.length ? ` · low: ${r.low_stock_skus.map((x) => x.split(' (')[0]).join(', ')}` : ''}`;
    default: return r.error ? `❓ ${r.error}` : `${TOOL_LABEL[name] || name}: ${status}`;
  }
}
function traceStart(id, name, args) {
  const el = document.createElement('li');
  el.className = 'tcard pending enter';
  el.innerHTML = `<p class="sum">⏳ ${esc(RUNNING[name] || 'Working…')}</p><div class="tech"><code class="fn">${esc(name)}()</code></div>`;
  $('#trace').prepend(el);
  traceCards.set(id, el);
}
function traceFill(ev, fresh = true) {
  let el = ev.call_id ?? ev.callId ? traceCards.get(ev.call_id ?? ev.callId) : null;
  const name = ev.tool_name ?? ev.toolName, args = ev.args || {}, res = ev.result || {};
  const ms = ev.execution_ms ?? ev.executionMs, sid = ev.session_id ?? ev.sessionId;
  const status = ev.status || res.status || 'OK';
  if (!el) {
    el = document.createElement('li');
    $('#trace').prepend(el);
    if (ev.call_id ?? ev.callId) traceCards.set(ev.call_id ?? ev.callId, el);
  }
  const tone = toneOf(status);
  if (el.classList.contains('cancelled')) return;
  el.className = `tcard ${tone}${fresh ? ' enter' : ''}`;
  const src = sid && String(sid).startsWith('SES') ? '🎙 voice' : sid === 'UPI-WEBHOOK' ? 'UPI' : 'console';
  pingZone('zone2');
  const txId = name === 'commit_khata_dispatch' && status === 'COMMITTED' && !res.duplicate ? res.tx_id : null;
  const undo = txId ? `<button class="btn s undo-btn" data-undo="${esc(txId)}">↶ Undo</button>` : '';
  const verified = !/Override verified/.test(ev.guardrail || '') ? ''
    : /\(console\)/.test(ev.guardrail) ? '<p class="verified">🛡 Credit given by a manual override. Recorded in the audit log.</p>'
    : '<p class="verified">🛡 You confirmed after hearing the credit warning. Recorded in the audit log.</p>';
  el.innerHTML = `<p class="sum">${esc(summarize(name, status, res, args))}</p>${verified}${undo}
    <div class="meta-line"><span>${src}</span><span>${new Date(ev.ts || Date.now()).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</span>
      <span class="tech"><code class="fn">${esc(name)}()</code> <span class="badge ${esc(status)}">${esc(status)}</span> ${ms ?? '—'} ms</span></span></div>
    <details class="tech"><summary>Details</summary>
      ${ev.guardrail ? `<div class="guard ${tone === 'bad' ? 'bad' : tone === 'ok' ? 'ok' : ''}">${esc(ev.guardrail)}</div>` : ''}
      <pre>${esc(JSON.stringify(args, null, 1))}</pre><pre>${esc(JSON.stringify(res, null, 1))}</pre></details>`;
  toolCount++;
  $('#tTools').textContent = `${toolCount} calls · last ${ms ?? '—'} ms`;
  $('#traceCount').textContent = `${toolCount} actions`;
}
function traceCancelled(id, rolledBack) {
  const el = traceCards.get(id);
  if (!el) return;
  el.className = 'tcard cancelled';
  const note = document.createElement('p');
  note.className = 'sum';
  note.textContent = rolledBack?.length ? '✋ You interrupted, so this was undone automatically.' : '✋ You interrupted, so this was cancelled before anything changed.';
  el.prepend(note);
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
const buyerName = (id) => erp.buyers.find((b) => b.id === id)?.name || id;
function renderLedger() {
  const sku = (id) => short(erp.inventory.find((k) => k.skuId === id)?.name);
  $('#ledgerList').innerHTML = erp.transactions.length ? erp.transactions.map((t) => `
    <li class="${t.status}"><span class="badge ${t.kind}">${t.kind}</span>
      <span><b>${esc(buyerName(t.buyer_id))}</b> ${t.sku_id ? `· ${Math.abs(t.quantity)} × ${esc(sku(t.sku_id))}` : ''} · ${esc(t.payment_mode || '')}
        ${t.override_risk ? '<span class="badge WARNING">override</span>' : ''}${t.note ? `<small class="tech"> ${esc(t.note)}</small>` : ''}
        <small style="display:block">${time(t.ts)}${t.invoice_no ? ' · ' + esc(t.invoice_no) : ''}${t.due_date && t.kind === 'DISPATCH' ? ' · due ' + esc(t.due_date) : ''}${t.allocations?.length ? ' · settled ' + t.allocations.map((a) => esc(a.invoice_no)).join(', ') : ''}</small></span>
      <span class="amt">${inr(t.amount)}${t.invoice ? `<button class="btn s bill-btn" data-bill="${esc(t.tx_id)}">🧾 Bill</button>` : ''}</span></li>`).join('') : '<p class="empty">No transactions yet today.</p>';
}

// ---- WhatsApp: vernacular reminder + scannable UPI QR + spoken voice note (Gemini TTS)
const LANG_NAME = { hi: 'Hindi', or: 'Odia', en: 'English' };
function renderWa() {
  $('#waPanel').innerHTML = erp.nudges.length ? erp.nudges.slice(0, 3).map((n) => `
    <div class="wa"><div class="hdr"><span>WhatsApp → ${esc(buyerName(n.buyer_id))} · ${LANG_NAME[n.language] || esc(n.language)}</span><span class="badge ${n.paid ? 'PAID' : n.delivery_status}">${n.paid ? 'PAID' : n.delivery_status === 'PREVIEW_READY' ? 'READY' : esc(n.delivery_status)}</span></div>
      <div class="wa-body"><div class="msg">${esc(n.text.replace(/upi:\/\/\S+/, '[UPI link]'))}</div>
        <a class="qr" href="${esc(n.upi_link)}" title="Scan or tap to pay ${inr(n.amount)} by UPI">${qrSvg(n.upi_link, { scale: 3 })}<small>Scan to pay ${inr(n.amount)}</small></a></div>
      <div class="actions">
        <button class="btn s" data-voice="${esc(n.message_id)}">▶ Play voice note (${LANG_NAME[n.language] || ''})</button>
        <a class="btn s" href="${esc(n.wa_link)}" target="_blank" rel="noopener">Open in WhatsApp ↗</a>
        ${n.paid || n.delivery_status === 'CANCELLED' ? '' : `<button class="btn s" data-pay="${esc(n.message_id)}">✓ Mark ${inr(n.amount)} received</button>`}</div></div>`).join('')
    : '<p class="empty">Payment reminders appear here, in the buyer\'s own language, with a UPI QR code.</p>';
  const tx = erp.transactions.find((t) => t.kind === 'DISPATCH' && t.invoice);
  $('#gstPanel').innerHTML = tx ? invoiceHtml(tx) : '';
}
function invoiceHtml(tx) {
  const v = tx.invoice, it = v.items[0];
  return `<div class="slip"><h3>TAX INVOICE · ${esc(v.seller.name)}</h3>
    <div class="r"><span>GSTIN ${esc(v.seller.gstin)}</span><span>${esc(v.invoiceNo)}</span></div>
    <div class="r"><span>Bill to: ${esc(v.buyer.name)}</span><span>${esc(v.date)}</span></div>
    <div class="r"><span>GSTIN ${esc(v.buyer.gstin || 'Unregistered')}</span><span>${v.dueDate ? 'Due ' + esc(v.dueDate) : ''}</span></div><hr/>
    <div class="r"><span>${esc(it.description)} (HSN ${esc(it.hsn)})</span></div>
    <div class="r"><span>${it.quantity} ${esc(it.unit)} × ${inr(it.rateInclTax)}</span><span>${inr(v.total)}</span></div><hr/>
    <div class="r"><span>Taxable value</span><span>${inr(v.taxableValue)}</span></div>
    ${v.igst ? `<div class="r"><span>IGST ${it.gstRate}% (inter-state)</span><span>${inr(v.igst)}</span></div>`
      : `<div class="r"><span>CGST ${it.gstRate / 2}%</span><span>${inr(v.cgst)}</span></div><div class="r"><span>SGST ${it.gstRate / 2}%</span><span>${inr(v.sgst)}</span></div>`}<hr/>
    <div class="r"><b>Total (${v.paymentMode === 'credit' ? 'on khata' : esc(v.paymentMode)})</b><b>${inr(v.total)}</b></div>
    <div class="r"><small>Place of supply ${esc(v.placeOfSupply)} · ${tx.status === 'REVERSED' ? 'CANCELLED' : 'computer-generated invoice'}</small></div></div>`;
}

// ---- Order being checked: live diff (50 → 20), split proposal, rate check
const DRAFT_LABEL = { PENDING: 'Waiting for you', COMMITTED: 'Saved', DISCARDED: 'Cancelled', SUPERSEDED: 'Replaced' };
const RISK_LABEL = { SAFE: 'Credit OK', RISK_WARNING: 'Credit risk', BLOCKED: 'No credit' };
function renderDrafts() {
  const d = erp.drafts?.[0];
  if (!d) { $('#drafts').innerHTML = '<p class="empty">Nothing being checked right now.</p>'; return; }
  const finalQty = d.committed_qty ?? d.quantity;
  const fromQty = d.previous?.quantity ?? (d.committed_qty != null && d.committed_qty !== d.quantity ? d.quantity : null);
  const qty = fromQty != null && fromQty !== finalQty
    ? `<s class="was">${fromQty} ${esc(d.unit)}</s> → <mark class="now">${finalQty} ${esc(d.unit)}</mark>` : `${finalQty} ${esc(d.unit)}`;
  const modeChange = d.previous && d.previous.payment_mode !== d.payment_mode ? `<s class="was">${esc(d.previous.payment_mode)}</s> → ` : '';
  const sp = d.split_option;
  $('#drafts').innerHTML = `<div class="draft ${d.status}">
    <div class="line"><b>${esc(d.buyer_name)} · ${qty} ${esc(short(d.sku_name))}</b><span class="badge ${d.status}">${DRAFT_LABEL[d.status] || d.status}</span></div>
    <div class="line"><span>Order ${inr(d.order_value)} · ${modeChange}${d.payment_mode === 'credit' ? 'on khata' : esc(d.payment_mode)}</span><span>Stock ${d.available_stock} → ${d.stock_after_dispatch ?? 'not enough'}</span></div>
    <div class="line"><span>Due ${inr(d.current_due)} → ${inr(d.projected_due)} (limit ${inr(d.credit_limit)})</span><span class="badge ${d.risk_flag}">${RISK_LABEL[d.risk_flag] || d.risk_flag}</span></div>
    ${d.price_check?.below_floor ? `<div class="line warn-line"><span>💸 Rate ${inr(d.price_check.quoted_rate)} is below the minimum ${inr(d.price_check.floor_rate)}</span><span class="badge WARNING">Confirm rate</span></div>` : ''}
    ${sp?.credit_qty ? `<div class="split"><b>Smart split:</b> ${sp.credit_qty} ${esc(d.unit)} on khata (${inr(sp.credit_value)}) + ${sp.pay_now_qty} ${esc(d.unit)} paid now (${inr(sp.pay_now_value)})</div>` : ''}
    ${d.suggested_upi_collection ? `<small>Or ask for <b>${inr(d.suggested_upi_collection)}</b> by UPI first</small>` : ''}
    ${d.risk_reasons?.length ? `<small class="tech">${esc(d.risk_reasons.join(' · '))}</small>` : ''}</div>`;
}

// ---- Brief: shareable owner digest + restock purchase order (approve by voice or button)
function renderBrief(b) {
  if (b) lastBrief = b;
  b = lastBrief;
  const pos = (erp?.purchaseOrders || []).slice(0, 3);
  const poHtml = pos.length ? `<h2 class="sub-h">Restock orders</h2>${pos.map((o) => `<div class="po"><div class="line"><b>${esc(o.po_id)}</b><span class="badge OK">${esc(o.status)}</span></div>
      <small>${o.items.map((i) => `${esc(short(i.sku_name))} × ${i.qty} ${esc(i.unit)}`).join(' · ')} · est. ${inr(o.total)}</small>
      <div class="actions"><a class="btn s" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(o.message)}">Send to distributor on WhatsApp ↗</a></div></div>`).join('')}` : '';
  if (!b) { $('#briefPanel').innerHTML = `<p class="empty">Say "Aaj ka total hisaab aur low-stock alert batao", or tap 5 · 📊 Owner brief.</p>${poHtml}`; return; }
  const restock = b.restock_suggestions || [];
  const digest = `BolLedger · ${b.date}\nSales ${inr(b.total_revenue)} (${b.dispatch_count} dispatches)\nCredit given ${inr(b.credit_extended)} · Collected ${inr(b.payments_collected)}\nReceivables ${inr(b.credit_exposure)} (overdue ${inr(b.overdue_receivables)})\nTop overdue: ${b.top_overdue_buyer ? `${b.top_overdue_buyer.name} ${inr(b.top_overdue_buyer.overdue_amount)}` : '—'}\nReorder: ${restock.map((r) => `${short(r.sku_name)} ${r.suggested_qty} ${r.unit}`).join(', ') || 'none'}`;
  $('#briefPanel').innerHTML = `<div class="card-head"><h2>Today · ${esc(b.date)}</h2><a class="btn s" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(digest)}">Share digest ↗</a></div>
    <div class="kpis">
      <div class="kpi"><span>Sales</span><b>${inr(b.total_revenue)}</b><small>${b.dispatch_count} dispatches</small></div>
      <div class="kpi"><span>Credit given</span><b>${inr(b.credit_extended)}</b><small>${b.risk_overrides} risk overrides</small></div>
      <div class="kpi"><span>Collected</span><b>${inr(b.payments_collected)}</b><small>${b.upi_nudges_sent} UPI links · ${inr(b.upi_nudge_amount)}</small></div>
      <div class="kpi"><span>To collect</span><b>${inr(b.credit_exposure)}</b><small>overdue ${inr(b.overdue_receivables)}</small></div>
    </div>
    <p class="foot"><b>Top overdue:</b> ${b.top_overdue_buyer ? `${esc(b.top_overdue_buyer.name)}: ${inr(b.top_overdue_buyer.overdue_amount)}, ${b.top_overdue_buyer.overdue_days} days` : 'none'} · <b>No credit:</b> ${esc(b.blocked_buyers.join(', ') || 'none')}</p>
    ${restock.length ? `<div class="restock"><h2 class="sub-h">Suggested restock</h2>${restock.map((r) => `<div class="line"><span>${esc(short(r.sku_name))}: ${r.stock_qty} left (reorder below ${r.reorder_threshold})</span><b>+${r.suggested_qty} ${esc(r.unit)} · ${inr(r.est_cost)}</b></div>`).join('')}
      <div class="actions"><button class="btn primary s" id="approveRestock">✓ Approve restock order</button><small>or say "Haan, restock order place kar do"</small></div></div>` : '<p class="foot">Stock is healthy. Nothing to reorder.</p>'}
    ${poHtml}`;
}
function render() {
  renderKhata(); renderStock(); renderLedger(); renderWa(); renderDrafts(); renderBrief();
}

// ---------------------------------------------------------------- live state via SSE
const es = new EventSource('/api/events');
es.addEventListener('state', (ev) => {
  const { changes, state } = JSON.parse(ev.data);
  prevErp = erp; erp = state;
  const first = changes.some((c) => c.reason === 'init');
  if (first) {
    traceCards.clear(); $('#trace').innerHTML = ''; toolCount = 0;
    [...state.toolEvents].reverse().forEach((e) => traceFill(e, false)); // history: no entrance animation
    if (state.brief) lastBrief = state.brief;
  }
  for (const c of changes) {
    if (c.reason === 'tool' && !first) traceFill(c.detail);
    if (c.reason === 'brief') { renderBrief(c.detail); }
    if (c.reason === 'restock') toast(`🛒 Restock order ${c.detail.po_id} placed · est. ${inr(c.detail.total)}`);
    if (c.reason === 'nudge') toast(`WhatsApp UPI link ready for ${state.buyers.find((b) => b.id === c.detail.buyer_id)?.name}`);
    if (c.reason === 'dispatch' && c.detail.low_stock_alert) toast(`Low stock: ${c.detail.sku_name} → ${c.detail.remaining_stock} ${c.detail.unit}`, true);
    if (c.reason === 'reset') { traceCards.clear(); $('#trace').innerHTML = ''; toolCount = 0; $('#briefPanel').innerHTML = '<p class="empty">Brief cleared.</p>'; }
  }
  const lat = state.latency;
  if (changes.some((c) => ['dispatch', 'payment', 'reversal', 'nudge', 'brief', 'cancellation'].includes(c.reason))) pingZone('zone3');
  if (lat?.count) $('#latStats').textContent = ` · typical ${(lat.p50 / 1000).toFixed(1)} s`;
  render();
  renderValue();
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
  const el = e.target.closest('[data-pay],[data-voice],[data-bill],[data-undo],#approveRestock');
  if (!el) return;
  if (el.dataset.pay) await fetch(`/api/nudges/${el.dataset.pay}/pay`, { method: 'POST' });
  if (el.dataset.voice) playVoiceNote(el);
  if (el.dataset.bill) openBill(el.dataset.bill);
  if (el.dataset.undo) {
    if (!confirm('Undo this dispatch? Stock goes back and the khata entry is reversed (history is kept).')) return;
    const r = await callTool('reverse_dispatch', { tx_id: el.dataset.undo, reason: 'UNDO_BUTTON' });
    if (r.status === 'REVERSED') { el.replaceWith(Object.assign(document.createElement('small'), { textContent: '↶ Undone' })); toast(`Undone: ${r.quantity_restored} back in stock`); }
    else toast(r.error || 'Could not undo', true);
  }
  if (el.id === 'approveRestock') { el.disabled = true; const r = await callTool('place_restock_order', {}); toast(r.po_id ? `Restock order ${r.po_id} placed` : r.error || 'Could not place order', !r.po_id); }
});

// ▶ vernacular voice note (Gemini TTS, generated on the server, cached)
let voiceAudio = null;
async function playVoiceNote(btn) {
  if (voiceAudio && !voiceAudio.paused) { voiceAudio.pause(); return; }
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = '⏳ Preparing voice…';
  try {
    const r = await fetch(`/api/nudges/${btn.dataset.voice}/voice`);
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Voice note unavailable');
    voiceAudio = new Audio(URL.createObjectURL(await r.blob()));
    voiceAudio.onended = voiceAudio.onpause = () => { btn.textContent = label; };
    await voiceAudio.play();
    btn.textContent = '⏸ Stop';
  } catch (err) { toast(err.message, true); btn.textContent = label; }
  btn.disabled = false;
}

// 🧾 bill slip: view, print (thermal-width), share on WhatsApp
function openBill(txId) {
  const tx = erp.transactions.find((t) => t.tx_id === txId);
  if (!tx?.invoice) return;
  const v = tx.invoice;
  $('#slipBody').innerHTML = invoiceHtml(tx);
  $('#slipShare').href = `https://wa.me/${String(v.buyer.phone || '').replace(/\D/g, '')}?text=${encodeURIComponent(`${v.seller.name}\nInvoice ${v.invoiceNo} · ${v.date}\n${v.items[0].quantity} ${v.items[0].unit} ${v.items[0].description}\nTotal ${inr(v.total)} (${v.paymentMode === 'credit' ? 'on khata, due ' + v.dueDate : v.paymentMode})`)}`;
  $('#slipDialog').showModal();
}
$('#slipClose').addEventListener('click', () => $('#slipDialog').close());
$('#slipPrint').addEventListener('click', () => {
  const w = window.open('', '_blank', 'width=420,height=640');
  if (!w) return toast('Allow pop-ups to print the bill.', true);
  w.document.write(`<!doctype html><title>Bill</title><style>body{font:12px ui-monospace,Menlo,monospace;width:72mm;margin:6mm}h3{text-align:center;font-size:13px;margin:0 0 4px}.r{display:flex;justify-content:space-between;gap:8px}hr{border:0;border-top:1px dashed #000}</style>${$('#slipBody').innerHTML}`);
  w.document.close(); w.focus(); w.print();
});

// 📷 kaccha slip photo / 🎥 live camera (~1 frame per second) into the same Gemini session
async function toJpeg(source, maxSide = 1024, quality = 0.75) {
  const w0 = source.videoWidth || source.naturalWidth || source.width, h0 = source.videoHeight || source.naturalHeight || source.height;
  const k = Math.min(1, maxSide / Math.max(w0, h0));
  const c = document.createElement('canvas'); c.width = Math.round(w0 * k); c.height = Math.round(h0 * k);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', quality);
}
$('#slipFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    if (!(await openSession())) return;
    await waitReady();
    const img = new Image(); img.src = URL.createObjectURL(file); await img.decode();
    const dataUrl = await toJpeg(img);
    const text = $('#textInput').value.trim() || 'Is parchi (kaccha slip) ko padho aur hisaab khata mein chadha do.';
    $('#textInput').value = '';
    const b = bubble('user', text); userBubble = null; agentBubble = null;
    const thumb = document.createElement('img'); thumb.src = dataUrl; thumb.className = 'thumb'; thumb.alt = 'Photo sent to BolLedger';
    b.prepend(thumb);
    speechEndAt = performance.now(); awaitingReply = true; turnAudioStarted = false; setOrb('thinking');
    ws.send(JSON.stringify({ type: 'image', mode: 'photo', data: dataUrl.split(',')[1], text }));
  } catch (err) { toast(err.message || 'Could not send the photo', true); }
});
let camStream = null, camTimer = null;
async function stopCamera() {
  clearInterval(camTimer); camTimer = null;
  camStream?.getTracks().forEach((t) => t.stop()); camStream = null;
  $('#camPreview').hidden = true; $('#camBtn').setAttribute('aria-pressed', 'false'); $('#camBtn').textContent = '🎥 Live camera';
}
$('#camBtn').addEventListener('click', async () => {
  if (camStream) return stopCamera();
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 640 } } });
    const v = $('#camPreview'); v.srcObject = camStream; v.hidden = false; await v.play();
    $('#camBtn').setAttribute('aria-pressed', 'true'); $('#camBtn').textContent = '⏹ Stop camera';
    if (!live) await startLive();
    camTimer = setInterval(async () => {
      if (!ready || !v.videoWidth) return;
      const d = await toJpeg(v, 640, 0.6);
      ws?.readyState === 1 && ws.send(JSON.stringify({ type: 'image', mode: 'frame', data: d.split(',')[1] }));
    }, 1000);
    toast('Camera on: show the slip and speak.');
  } catch (err) { toast(err.name === 'NotAllowedError' ? 'Camera permission denied.' : err.message, true); stopCamera(); }
});
$('#resetBtn').addEventListener('click', async () => {
  if (!confirm('Reset khata, stock and ledger to seed data?')) return;
  await fetch('/api/reset', { method: 'POST' });
  toast('Seed data restored');
});
