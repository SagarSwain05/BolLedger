// Business time is India Standard Time (UTC+05:30, no DST) regardless of the server clock (Render runs UTC).
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY = 86400000;

let clock = () => new Date();
/** Tests can freeze/shift time. */
export function setClock(fn) { clock = fn || (() => new Date()); }
export const now = () => clock();

/** 'YYYY-MM-DD' calendar date in IST. */
export function istDate(d = now()) { return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10); }

/** UTC ISO timestamp of 00:00 IST on the current IST day. */
export function startOfTodayIST(d = now()) {
  return new Date(Date.parse(istDate(d) + 'T00:00:00Z') - IST_OFFSET_MS).toISOString();
}

export function addDays(dateStr, n) { return new Date(Date.parse(dateStr + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10); }
export function daysBetween(fromStr, toStr) { return Math.round((Date.parse(toStr + 'T00:00:00Z') - Date.parse(fromStr + 'T00:00:00Z')) / DAY); }

/** Indian financial year label in IST, e.g. '2026-27' (FY starts 1 April). */
export function fiscalYear(d = now()) {
  const [y, m] = istDate(d).split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}
