# BolLedger: build tracker

## Done

| Area | Status |
|---|---|
| Voice core: Gemini Live relay, 16k/24k audio, VAD tuning, barge-in, cancellation rollback, resumption, multi-key failover | ✅ |
| Rules engine: 8 tools, risk guardrails, fuzzy vernacular matching, unit conversion | ✅ |
| Verified credit override (warning voiced, then merchant spoke; `EVALUATE_FIRST` / `CONFIRMATION_NOT_HEARD`) | ✅ |
| Invoice ageing with due dates in IST; oldest-first payments; overpayment kept as advance; reversal refunds the paid part to advance | ✅ |
| Idempotent tool calls (unique index on `(kind, tool_call_id)`) | ✅ |
| Invoice numbering per financial year (IST); IGST for out-of-state buyers; buyer GSTIN/state | ✅ |
| Undo scoped to the counter (session); WhatsApp recall flagged when already delivered | ✅ |
| MongoDB durable storage (outbox mirror + restore on boot), final flush on shutdown | ✅ |
| Bring-your-own Gemini key (browser-only), shared key capped or disabled (`ALLOW_SHARED_KEY`) | ✅ |
| Security: key in header, no key material in status, same-origin writes and `/live`, per-IP rate limits, session caps, WS payload/flood/idle guards | ✅ |
| Ops: `/healthz`, `/api/status`, status page, tokenless restart with cooldown, crash auto-restart, idle on free tier | ✅ |
| UI: 3-zone Command Center, mobile zone switcher, IGST/advance/ageing display, prices from config | ✅ |
| Tests: 27 (rules, ledger correctness, live loop vs mock Gemini, MongoDB persistence) + GitHub Actions CI | ✅ |
| Deployed: Render free tier (Frankfurt) | ✅ |
| Landing page `/`, onboarding sign-in `/start` with mic & noise check | ✅ |
| Voice UX: orb state machine, barge-in flash + counter, sound cues, acoustic meter (SNR, confidence), push-to-talk, reply-language preference, try-saying pills, cost & time-saved panel, 5-tab fix | ✅ |
| Verified with real audio (TTS + noise via WebSocket) and the real browser app (fake mic via DevTools protocol) | ✅ |
| Vision: kaccha-slip photo + 1 fps live camera; verified with a handwritten slip | ✅ |
| Proactive audio + meta-reply guard (ignores side-talk); affective dialog tested (breaks sessions, kept off) | ✅ |
| Smart credit split, margin guard (floor rate), live draft diff, restock purchase orders by voice | ✅ |
| WhatsApp UPI QR (own encoder, decode-verified), Gemini-TTS voice notes, printable bill slip, shareable digest | ✅ |

## Known gaps (production hardening, intentionally out of scope for the demo)

| Gap | Why it matters | Next step |
|---|---|---|
| No merchant accounts or tenants | Anyone with the URL shares one demo ledger | Login (OTP), a ledger and drafts per tenant |
| Single instance | Rate limits, drafts and the confirmation evidence live in memory | Redis for limits/drafts, or sticky sessions |
| Hand-rolled WebSocket server | Hardened (caps, flood guard, idle timeout) but less battle-tested than `ws` | Swap to `ws` if dependencies are allowed |
| Buyer and SKU master data come from seed | No UI to add buyers or products | CRUD screens plus voice "naya buyer add karo" |
| WhatsApp delivery needs a bridge | Out of the box: `wa.me` link + UPI intent | WhatsApp Business API webhook |
| Mic demo, rehearsal, video | Needs a human with a microphone | Record the 60 s script in README |
