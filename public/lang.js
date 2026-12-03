// Code-switch detector + entity tagging for the live transcript.
const HINDI_WORDS = /\b(ko|ka|ki|ke|bhej|bhejo|bhej do|kar|karo|do|hai|hain|nahi|nahin|sirf|aur|mein|ruko|bora|peti|udhaar|khata|kitna|baaki|bacha|aaj|hisaab|batao|wala|bhai|ji|diya|diye|pichle|din|lekin|haan|abhi|likh|daal|chahiye)\b/i;
const ODIA_ROMAN = /\b(ku|re|achi|kete|dia|diantu|pathao|pathei|kara|karantu|heba|nahin|bhai|mate|sabu|aji|hisab|bastaa|bosta|tanka|baki)\b/i;

export function detectLanguage(text) {
  if (!text) return null;
  const odia = /[଀-୿]/.test(text), deva = /[ऀ-ॿ]/.test(text), tamil = /[஀-௿]/.test(text);
  const latin = /[a-z]{3,}/i.test(text);
  if (odia) return latin ? 'Odia-En' : 'Odia';
  if (tamil) return latin ? 'Tanglish' : 'Tamil';
  if (deva) return latin ? 'Hinglish' : 'Hindi';
  const words = text.toLowerCase().match(/[a-z]+/g) || [];
  const hi = words.filter((w) => HINDI_WORDS.test(w)).length;
  const or = words.filter((w) => ODIA_ROMAN.test(w)).length;
  if (or >= 2 && or >= hi) return 'Odia-En';
  if (hi >= 1) return 'Hinglish';
  return 'English';
}

const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Wrap buyer / product / quantity / amount mentions in tag spans. */
export function tagEntities(text, state) {
  const rules = [];
  for (const b of state?.buyers || []) for (const a of [b.name, ...b.aliases]) if (a.length > 3) rules.push({ re: a, kind: 'buyer', label: b.name });
  for (const k of state?.inventory || []) for (const a of k.aliases) if (a.length > 2) rules.push({ re: a, kind: 'sku', label: k.name.split(' (')[0] });
  rules.sort((x, y) => y.re.length - x.re.length);
  const unit = '(?:bora|bori|bags?|katta|peti|cartons?|tins?|quintals?|kg|kilo|बोरा|पेटी)';
  const pattern = new RegExp(
    `(₹\\s?[\\d,]+(?:\\.\\d+)?|\\b[\\d,]+\\s?(?:rupaye|rupees|rs)\\b)|(\\b\\d+\\s?${unit})|${rules.map((r) => `(${reEsc(r.re)})`).join('|') || '(?!x)x'}`,
    'giu',
  );
  let out = '', last = 0, m;
  while ((m = pattern.exec(text))) {
    out += esc(text.slice(last, m.index));
    let kind, label;
    if (m[1]) { kind = 'amt'; label = 'Amount'; }
    else if (m[2]) { kind = 'qty'; label = 'Qty'; }
    else {
      const idx = m.slice(3).findIndex(Boolean);
      kind = rules[idx].kind; label = kind === 'buyer' ? 'Buyer' : 'SKU';
    }
    out += `<mark class="ent ent-${kind}" title="${label}">${esc(m[0])}</mark>`;
    last = m.index + m[0].length;
    if (m[0].length === 0) pattern.lastIndex++;
  }
  return out + esc(text.slice(last));
}
