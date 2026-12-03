// OpenAPI-style function declarations sent to Gemini Live in the setup message.
import { config } from '../lib/env.js';

const S = (description, extra = {}) => ({ type: 'STRING', description, ...extra });
const N = (description) => ({ type: 'NUMBER', description });

const declarations = [
  {
    name: 'evaluate_credit_and_stock',
    description: 'ALWAYS call first for any new order/dispatch. Fuzzy-resolves the spoken buyer name and product (Hinglish/Odia aliases like "sarso tel", "cheeni", "chawal"), converts regional units (bora, peti, katta, quintal, tin, kg), checks warehouse stock and the buyer\'s credit risk (overdue > 30 days, utilisation > 85%, blocked). Read-only: does not change any data.',
    parameters: {
      type: 'OBJECT',
      properties: {
        buyer_name: S('Buyer/shop name exactly as spoken, e.g. "Gupta Stores", "Ramesh bhai", "Mahapatra babu".'),
        sku_query: S('Product as spoken, e.g. "sarso tel", "basmati rice", "cheeni", "toor dal".'),
        quantity: N('Quantity as spoken (number).'),
        unit: S('Unit as spoken: bora, katta, peti, carton, tin, quintal, kg. Omit if not said.'),
        payment_mode: S('credit (udhaar/khata), cash, or upi. Default credit when merchant says "khata mein likh do".', { enum: ['credit', 'cash', 'upi'] }),
      },
      required: ['buyer_name', 'sku_query', 'quantity'],
    },
  },
  {
    name: 'commit_khata_dispatch',
    description: 'Atomically dispatch goods: deducts warehouse stock, posts the khata/ledger entry, updates buyer due (if credit) and generates the GST slip. Only call after evaluate_credit_and_stock and after the merchant has clearly instructed the dispatch. If the evaluation was RISK_WARNING, set override_risk=true ONLY when the merchant explicitly confirms after hearing the warning (e.g. "haan bhej do", "20 carton karo"). BLOCKED buyers cannot get credit — use cash/upi.',
    parameters: {
      type: 'OBJECT',
      properties: {
        buyer_id: S('buyer_id returned by evaluate_credit_and_stock, e.g. BUY-01.'),
        sku_id: S('sku_id returned by evaluate_credit_and_stock, e.g. SKU-OIL-15.'),
        quantity: N('Final quantity (in the unit given). Use the CORRECTED quantity if the merchant changed it.'),
        unit: S('Unit, if different from the SKU stocking unit.'),
        payment_mode: S('credit, cash or upi.', { enum: ['credit', 'cash', 'upi'] }),
        override_risk: { type: 'BOOLEAN', description: 'true only if the merchant explicitly confirmed proceeding on credit despite a RISK_WARNING. The server verifies the merchant actually spoke after the warning.' },
        draft_id: S('draft_id returned by evaluate_credit_and_stock (links this commit to the warning the merchant heard).'),
        credit_days: N('Credit period in days if the merchant states one ("15 din ke udhaar pe"). Omit to use the buyer default.'),
      },
      required: ['buyer_id', 'sku_id', 'quantity', 'payment_mode'],
    },
  },
  {
    name: 'send_whatsapp_upi_nudge',
    description: 'Send the buyer a polite WhatsApp payment reminder in their preferred language (Hindi/Odia/English) with a UPI deep link for the given amount.',
    parameters: {
      type: 'OBJECT',
      properties: {
        buyer_id: S('buyer_id if known.'),
        buyer_name: S('Buyer name as spoken, if buyer_id unknown.'),
        amount: N('Amount in rupees to request.'),
        language: S('Override language: hi, or, en. Omit to use the buyer preference.', { enum: ['hi', 'or', 'en'] }),
      },
      required: ['amount'],
    },
  },
  {
    name: 'get_daily_executive_brief',
    description: 'End-of-day owner brief: today\'s revenue, credit extended, collections, UPI nudges sent, total receivables, risky buyers and low-stock SKUs needing reorder.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'record_payment',
    description: 'Record money received from a buyer (cash/UPI/cheque), reducing their khata due. Use when merchant says e.g. "Gupta ji ne 20,000 de diye".',
    parameters: {
      type: 'OBJECT',
      properties: {
        buyer_id: S('buyer_id if known.'),
        buyer_name: S('Buyer name as spoken.'),
        amount: N('Amount received in rupees.'),
        mode: S('cash, upi or cheque.', { enum: ['cash', 'upi', 'cheque'] }),
      },
      required: ['amount'],
    },
  },
  {
    name: 'reverse_dispatch',
    description: 'Undo/cancel a dispatch already committed (merchant says "galti ho gayi, last entry cancel karo"). Restores stock and reverses the khata entry with a compensating ledger entry.',
    parameters: {
      type: 'OBJECT',
      properties: {
        tx_id: S('Transaction id, if known.'),
        buyer_name: S('Buyer whose last dispatch should be reversed.'),
        reason: S('Short reason.'),
      },
    },
  },
  {
    name: 'get_buyer_khata',
    description: 'Look up a buyer\'s khata: credit limit, current due, overdue days, risk status and recent entries. Use for questions like "Ramesh ka kitna baaki hai?"',
    parameters: { type: 'OBJECT', properties: { buyer_name: S('Buyer name as spoken.') }, required: ['buyer_name'] },
  },
  {
    name: 'get_stock',
    description: 'Check warehouse stock for one product, or all products if sku_query is omitted. Use for "cheeni kitna bacha hai?"',
    parameters: { type: 'OBJECT', properties: { sku_query: S('Product as spoken. Omit for full stock list.') } },
  },
];

export function toolDeclarations() {
  if (!config.nonBlockingTools) return [{ functionDeclarations: declarations }];
  // Async (NON_BLOCKING) calling for the read-only tools so the agent keeps talking while they run.
  const nb = new Set(['evaluate_credit_and_stock', 'get_daily_executive_brief', 'get_buyer_khata', 'get_stock']);
  return [{ functionDeclarations: declarations.map((d) => (nb.has(d.name) ? { ...d, behavior: 'NON_BLOCKING' } : d)) }];
}
export const TOOL_DECLARATIONS = declarations;
