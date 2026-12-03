// Fuzzy resolution of spoken buyer names, SKU aliases and regional trade units.
// Handles Hinglish/Odia-English romanisation drift ("sarso tel" ~ "sarson ka tel"),
// native-script aliases (सरसों तेल, ସୋରିଷ ତେଲ) and filler words ("bhai", "ji", "ko").

const FILLERS = new Set([
  'ji', 'bhai', 'bhaiya', 'sahab', 'saheb', 'seth', 'babu', 'mr', 'shri', 'shree', 'ka', 'ki', 'ke', 'ko',
  'wala', 'wale', 'waale', 'the', 'of', 'se', 'ne', 'mein', 'me', 'aur', 'and', 'ra', 're', 'nka', 'ku',
]);

export function normalize(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t && !FILLERS.has(t))
    .join(' ')
    .trim();
}

// Collapse common romanisation variants so "sarso", "sarson", "sarsoon" converge.
export function phonetic(s) {
  return normalize(s)
    .replace(/aa/g, 'a').replace(/ee/g, 'i').replace(/oo/g, 'u')
    .replace(/w/g, 'v').replace(/ph/g, 'f').replace(/z/g, 'j')
    .replace(/(sh|ss)/g, 's').replace(/([a-z])\1+/g, '$1')
    .replace(/n(?=\s|$)/g, '') // trailing nasal: sarson -> sarso
    .replace(/h(?=\s|$)/g, ''); // trailing aspirate: cheeni ~ chini
}

export function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

const sim = (a, b) => (!a && !b ? 1 : 1 - levenshtein(a, b) / Math.max(a.length, b.length));

export function scoreAlias(query, alias) {
  const q = normalize(query), a = normalize(alias);
  if (!q || !a) return 0;
  if (q === a) return 1;
  const pq = phonetic(q), pa = phonetic(alias);
  if (pq === pa) return 0.97;
  const qt = pq.split(' '), at = pa.split(' ');
  // Every alias token present in the query (e.g. "gupta" in "gupta kirana wale") is a strong signal.
  const tokenHits = at.filter((t) => qt.some((x) => x === t || (t.length > 3 && sim(x, t) >= 0.8))).length;
  const coverage = tokenHits / at.length;
  const reverse = qt.filter((t) => at.some((x) => x === t || (t.length > 3 && sim(x, t) >= 0.8))).length / qt.length;
  const whole = sim(pq, pa);
  const contains = pq.includes(pa) || pa.includes(pq) ? 0.9 : 0;
  return Math.max(whole, contains, coverage * 0.6 + reverse * 0.35);
}

/**
 * Rank entities by best alias score. Returns { match, score, candidates, ambiguous }.
 * @param {string} query
 * @param {Array<object>} items
 * @param {(item:object)=>string[]} aliasesOf
 */
export function resolve(query, items, aliasesOf, { threshold = 0.62, margin = 0.06 } = {}) {
  const ranked = items
    .map((item) => ({ item, score: Math.max(0, ...aliasesOf(item).map((a) => scoreAlias(query, a))) }))
    .sort((x, y) => y.score - x.score);
  const [top, second] = ranked;
  if (!top || top.score < threshold) {
    return { match: null, score: top?.score ?? 0, candidates: ranked.slice(0, 3), ambiguous: false };
  }
  const ambiguous = !!second && top.score < 0.95 && top.score - second.score < margin;
  return { match: ambiguous ? null : top.item, score: top.score, candidates: ranked.slice(0, 3), ambiguous };
}

// Regional trade units -> canonical unit family.
const UNIT_FAMILY = {
  sack: ['bora', 'bori', 'boriya', 'bag', 'bags', 'sack', 'sacks', 'katta', 'katte', 'kattа', 'bosta', 'basta', 'ବସ୍ତା', 'बोरा', 'बोरी', 'कट्टा'],
  carton: ['carton', 'cartons', 'peti', 'petiyan', 'box', 'boxes', 'dibba', 'pack', 'packs', 'case', 'पेटी', 'କାର୍ଟନ'],
  tin: ['tin', 'tins', 'dabba', 'canister', 'pipa', 'peepa', 'टिन', 'डब्बा', 'ଟିଣ'],
  quintal: ['quintal', 'quintals', 'kwintal', 'kuintal', 'qtl', 'क्विंटल', 'କ୍ୱିଣ୍ଟାଲ'],
  kg: ['kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms', 'किलो', 'କିଲୋ'],
};

export function unitFamily(unit) {
  const u = normalize(unit);
  if (!u) return null;
  for (const [fam, words] of Object.entries(UNIT_FAMILY)) {
    if (words.some((w) => normalize(w) === u)) return fam;
  }
  for (const [fam, words] of Object.entries(UNIT_FAMILY)) {
    if (words.some((w) => sim(phonetic(w), phonetic(u)) >= 0.75)) return fam;
  }
  return null;
}

/**
 * Convert a spoken quantity+unit into the SKU's stocking unit.
 * Returns { qty, convertedFrom?, error? }
 */
export function toStockUnits(sku, quantity, unit) {
  const q = Number(quantity);
  if (!Number.isFinite(q) || q <= 0) return { error: 'INVALID_QUANTITY' };
  const fam = unit ? unitFamily(unit) : null;
  if (!unit || !fam || fam === sku.unitFamily) return { qty: q };
  const factor = sku.conversions?.[fam];
  if (!factor) return { error: 'UNIT_MISMATCH', detail: `${sku.name} is stocked per ${sku.unit}; cannot convert from "${unit}".` };
  const converted = q * factor;
  return { qty: Math.round(converted * 100) / 100, convertedFrom: { quantity: q, unit: fam, factor } };
}
