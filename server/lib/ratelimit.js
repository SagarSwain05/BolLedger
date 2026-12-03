// Fixed-window rate limiter keyed by client (IP) and bucket. In-memory; fine for a single instance.
const windows = new Map(); // `${bucket}:${key}` -> { start, count }

export function allow(bucket, key, limit, windowMs = 60000) {
  const id = `${bucket}:${key}`;
  const t = Date.now();
  let w = windows.get(id);
  if (!w || t - w.start >= windowMs) { w = { start: t, count: 0 }; windows.set(id, w); }
  w.count++;
  return w.count <= limit;
}

setInterval(() => {
  const t = Date.now();
  for (const [id, w] of windows) if (t - w.start > 10 * 60000) windows.delete(id);
}, 60000).unref();

/** Real client IP behind Render/other proxies. */
export function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}

/** Browser requests from another site are refused; non-browser clients (no Origin) are rate-limited instead. */
export function sameOrigin(req, allowed = []) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const o = new URL(origin);
    return o.host === req.headers.host || allowed.includes(o.origin);
  } catch { return false; }
}
