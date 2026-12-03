// Microphone permission: detect state, ask politely, and explain how to fix a block on THIS device/browser.
const ua = navigator.userAgent;

/** In-app browsers (opened from WhatsApp, Instagram, a QR scanner…) usually block the microphone entirely. */
export const inAppBrowser = () =>
  /FBAN|FBAV|FB_IAB|Instagram|WhatsApp|Line\/|Twitter|Snapchat|LinkedInApp|MicroMessenger|; wv\)/i.test(ua);

function device() {
  // Android first: the iPadOS heuristic below (Mac platform + touch) must never capture an Android phone.
  if (/Android/.test(ua)) return /SamsungBrowser/.test(ua) ? 'android-samsung' : /Firefox/.test(ua) ? 'android-firefox' : 'android-chrome';
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (ios) return /CriOS/.test(ua) ? 'ios-chrome' : /FxiOS/.test(ua) ? 'ios-firefox' : 'ios-safari';
  return /Edg\//.test(ua) ? 'desktop-edge' : /Firefox/.test(ua) ? 'desktop-firefox' : /Safari/.test(ua) && !/Chrome/.test(ua) ? 'desktop-safari' : 'desktop-chrome';
}

/** 'granted' | 'prompt' | 'denied' | 'unknown' | 'unsupported' | 'inapp' */
export async function micState() {
  if (inAppBrowser()) return 'inapp';
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) return 'unsupported';
  try { return (await navigator.permissions.query({ name: 'microphone' })).state; } catch { return 'unknown'; } // Safari/older: unknown
}

/** Watch for the user changing the permission in browser settings (Chrome/Edge/Safari 16+). */
export async function onMicStateChange(fn) {
  try { const s = await navigator.permissions.query({ name: 'microphone' }); s.onchange = () => fn(s.state); } catch {}
}

/** Ask for the mic (must run inside a tap/click). Resolves true, or throws an Error with .kind. */
export async function requestMic() {
  if (inAppBrowser()) throw Object.assign(new Error('In-app browser'), { kind: 'inapp' });
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('Not supported'), { kind: 'unsupported' });
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((t) => t.stop());
    return true;
  } catch (e) { throw Object.assign(e, { kind: classify(e) }); }
}

/** Map a getUserMedia error to a fix category. */
export function classify(e) {
  if (e?.kind) return e.kind;
  switch (e?.name) {
    case 'NotAllowedError': case 'PermissionDeniedError': case 'SecurityError': return 'denied';
    case 'NotFoundError': case 'DevicesNotFoundError': case 'OverconstrainedError': return 'notfound';
    case 'NotReadableError': case 'TrackStartError': case 'AbortError': return 'busy';
    default: return inAppBrowser() ? 'inapp' : 'other';
  }
}

const STEPS = {
  'android-chrome': ['Tap the <b>⚙ / 🔒</b> icon at the left of the address bar.', 'Tap <b>Permissions → Microphone → Allow</b>.', 'Come back and tap <b>Try again</b>.',
    'Still blocked? Phone <b>Settings → Apps → Chrome → Permissions → Microphone → Allow</b>.'],
  'android-samsung': ['Tap <b>☰ → Settings → Sites and downloads → Site permissions → Microphone</b>.', 'Allow this site, then tap <b>Try again</b>.'],
  'android-firefox': ['Tap the <b>🔒</b> icon in the address bar → <b>Microphone → Allowed</b>.', 'Then tap <b>Try again</b>.'],
  'ios-safari': ['Tap <b>aA</b> in the address bar → <b>Website Settings</b>.', 'Set <b>Microphone → Allow</b>, then tap <b>Try again</b>.',
    'Still blocked? iPhone <b>Settings → Safari → Microphone → Ask</b>.'],
  'ios-chrome': ['Open iPhone <b>Settings → Chrome</b> and turn on <b>Microphone</b>.', 'Come back, reload this page and tap <b>Try again</b>.'],
  'ios-firefox': ['Open iPhone <b>Settings → Firefox</b> and turn on <b>Microphone</b>.', 'Come back and tap <b>Try again</b>.'],
  'desktop-chrome': ['Click the <b>🔒 / 🎙</b> icon at the left of the address bar.', 'Set <b>Microphone → Allow</b>, then click <b>Try again</b>.'],
  'desktop-edge': ['Click the <b>🔒</b> icon in the address bar → <b>Permissions for this site → Microphone → Allow</b>.', 'Then click <b>Try again</b>.'],
  'desktop-safari': ['Menu <b>Safari → Settings → Websites → Microphone</b>.', 'Set this site to <b>Allow</b>, then click <b>Try again</b>.'],
  'desktop-firefox': ['Click the <b>🎙 (crossed)</b> icon in the address bar and remove the block.', 'Then click <b>Try again</b>.'],
};

/** Plain-language help for a problem kind. Returns { title, html, primary } where primary is the main button label. */
export function micHelp(kind) {
  const list = (items) => `<ol class="steps">${items.map((s) => `<li>${s}</li>`).join('')}</ol>`;
  switch (kind) {
    case 'prompt': case 'unknown': return {
      title: '🎙 Allow your microphone',
      html: '<p>BolLedger works by voice. Your browser will ask once for the microphone. Please tap <b>Allow</b>.</p><p class="foot">It listens only while your shift is on (the mic button glows green). Audio is sent live to Gemini and is not recorded or stored by BolLedger.</p>',
      primary: 'Allow microphone',
    };
    case 'denied': return {
      title: '🎙 The microphone is blocked',
      html: `<p>Your browser is blocking the microphone for this site. To fix it:</p>${list(STEPS[device()] || STEPS['desktop-chrome'])}<p class="foot">You can still type your orders in the box under the mic.</p>`,
      primary: 'Try again',
    };
    case 'inapp': return {
      title: '📱 Open in Chrome or Safari',
      html: `<p>You opened BolLedger inside another app (WhatsApp, Instagram or a QR scanner). These built-in browsers don't allow the microphone.</p>${list(['Tap <b>⋮</b> or <b>…</b> at the top of the screen.', 'Choose <b>Open in Chrome</b> (Android) or <b>Open in Safari</b> (iPhone).', 'Or copy the link below and paste it into Chrome or Safari.'])}`,
      primary: 'Copy link',
    };
    case 'unsupported': return {
      title: '🌐 This browser can\'t use the microphone',
      html: '<p>Please open BolLedger in a recent <b>Chrome</b>, <b>Edge</b> or <b>Safari</b>, at its secure <b>https://</b> address.</p>',
      primary: 'Copy link',
    };
    case 'notfound': return {
      title: '🎧 No microphone found',
      html: '<p>We couldn\'t find a microphone. Plug in a headset or check that your device has one, then try again.</p>',
      primary: 'Try again',
    };
    case 'busy': return {
      title: '📞 The microphone is busy',
      html: '<p>Another app is using the microphone (a call, a voice recorder, another tab). Close it, then try again.</p>',
      primary: 'Try again',
    };
    default: return { title: '🎙 Microphone problem', html: '<p>Something stopped the microphone from starting. Please try again.</p>', primary: 'Try again' };
  }
}
