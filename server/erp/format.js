// Indian number formatting + GST invoice + vernacular WhatsApp/UPI templates.
import { config } from '../lib/env.js';

export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** ₹1,20,000 style grouping. */
export function inr(n, { decimals = 0 } = {}) {
  const neg = n < 0;
  const [int, frac] = Math.abs(Number(n)).toFixed(decimals).split('.');
  const last3 = int.slice(-3);
  const rest = int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}₹${rest ? rest + ',' : ''}${last3}${frac ? '.' + frac : ''}`;
}

/** GST-inclusive price -> taxable value + CGST/SGST (intra-state) or IGST. */
export function buildInvoice({ invoiceNo, buyer, sku, quantity, paymentMode, ts = new Date() }) {
  const total = round2(quantity * sku.unitPrice);
  const taxable = round2(total / (1 + sku.gstRate / 100));
  const tax = round2(total - taxable);
  const intraState = true; // seeded buyers are all in the merchant's state (Odisha, 21)
  return {
    invoiceNo,
    date: ts.toISOString().slice(0, 10),
    seller: { name: config.merchant.name, gstin: config.merchant.gstin },
    buyer: { id: buyer.id, name: buyer.name, phone: buyer.phone },
    items: [{
      skuId: sku.skuId, description: sku.name, hsn: sku.hsn, quantity, unit: sku.unit,
      rateInclTax: sku.unitPrice, gstRate: sku.gstRate, taxableValue: taxable,
    }],
    taxableValue: taxable,
    cgst: intraState ? round2(tax / 2) : 0,
    sgst: intraState ? round2(tax - round2(tax / 2)) : 0,
    igst: intraState ? 0 : tax,
    total,
    paymentMode,
    placeOfSupply: `${config.merchant.stateCode}-Odisha`,
  };
}

export function upiLink({ amount, buyer, ref }) {
  const q = new URLSearchParams({
    pa: config.merchant.vpa, pn: config.merchant.name, am: Number(amount).toFixed(2), cu: 'INR',
    tn: `Khata payment - ${buyer.name}`, tr: ref,
  });
  return `upi://pay?${q.toString().replace(/\+/g, '%20')}`;
}

const TEMPLATES = {
  hi: ({ buyer, amount, due, link }) =>
    `नमस्ते ${buyer.name} जी 🙏\n${config.merchant.name} की ओर से याद दिला रहे हैं — आपके खाते में ${inr(due)} बकाया है।\n` +
    `कृपया ${inr(amount)} का भुगतान इस UPI लिंक से कर दें:\n${link}\nधन्यवाद! आपका व्यापार हमारे लिए महत्वपूर्ण है।`,
  or: ({ buyer, amount, due, link }) =>
    `ନମସ୍କାର ${buyer.name} 🙏\n${config.merchant.name} ତରଫରୁ ମନେ ପକାଉଛୁ — ଆପଣଙ୍କ ଖାତାରେ ${inr(due)} ବାକି ଅଛି।\n` +
    `ଦୟାକରି ${inr(amount)} ଏହି UPI ଲିଙ୍କରେ ପଇଠ କରନ୍ତୁ:\n${link}\nଧନ୍ୟବାଦ!`,
  en: ({ buyer, amount, due, link }) =>
    `Namaste ${buyer.name} 🙏\nA gentle reminder from ${config.merchant.name}: your khata balance is ${inr(due)}.\n` +
    `Please pay ${inr(amount)} using this UPI link:\n${link}\nThank you for your business!`,
};

export function nudgeText(lang, args) {
  return (TEMPLATES[lang] || TEMPLATES.en)(args);
}

export function waLink(phone, text) {
  return `https://wa.me/${String(phone).replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
}
