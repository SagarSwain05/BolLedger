# BolLedger

**Autonomous vernacular supply-chain and working-capital voice agent for Indian MSMEs, built on the Gemini Live API.**

A wholesale merchant talks hands-free in a noisy godown, in Hinglish, Odia-English, Hindi or English.
In one interruptible conversation BolLedger checks the buyer's credit risk and warehouse stock, warns before
extending risky *udhaar*, posts the dispatch to the *khata* atomically, generates a GST invoice, and sends a
WhatsApp UPI payment link in the buyer's language.

> Track 4, Open Innovation: Real-World Voice AI with Google Gemini

**Live:** https://bolledger-app.onrender.com (landing) · [/start](https://bolledger-app.onrender.com/start) (set up your counter) · [/app](https://bolledger-app.onrender.com/app) (Command Center) · [/status](https://bolledger-app.onrender.com/status) (health & restart)
(free tier: the service sleeps after ~15 min idle, and the first visit after that takes about 30–60 s to wake it)

![tests](https://github.com/SagarSwain05/BolLedger/actions/workflows/test.yml/badge.svg)

---

## The problem

Wholesale mandis and B2B kirana distributors run on verbal *udhaar* and handwritten *kaccha* slips. Merchants
extend fresh credit to buyers who are already overdue, because checking the ledger mid-deal is too slow. Then they
spend hours every night re-typing slips into accounts. Their hands are busy, the floor is loud, and the
software assumes English keyboard fluency.

## What it does

```
Merchant: "Bhai, Gupta Stores ke liye 50 carton sarso tel pack kar do, aur unke khata mein daal do."
  🔧 evaluate_credit_and_stock(buyer="Gupta Stores", sku="sarso tel", qty=50, unit="carton")   → RISK_WARNING (6 ms)
Agent:    "Gupta Stores ka ₹45,000 overdue hai 32 dinon se, aur inka credit limit ₹50,000 hai. Abhi 50 carton oil
           ka order value ₹46,000 hai. Kya credit par dispatch karein ya pehle UPI link bhejen?"

Merchant (interrupting): "50 nahi, sirf 20 carton karo credit pe, aur 20,000 ka UPI link WhatsApp pe bhej do."
  🔧 commit_khata_dispatch(BUY-01, SKU-OIL-15, 20, credit, override_risk=true, draft_id=DRAFT-…)  → COMMITTED (5 ms)
  🔧 send_whatsapp_upi_nudge(BUY-01, 20000)                                                     → SENT (2 ms)  [parallel]
Agent:    "20 carton mustard oil dispatch kar diya hai. Stock ab 100 carton bacha hai, aur total khata balance
           ₹63,400 ho gaya hai. ₹20,000 ka UPI payment link WhatsApp par bhej diya hai."
```

*This is a real `gemini-3.8-live` transcript through this codebase. Every number spoken came from a tool result.
The credit override was accepted only after the server verified that the merchant spoke after the warning.*

## Features

| Capability | How |
|---|---|
| **Native audio-to-audio** | Gemini Live `BidiGenerateContent` over WebSocket, with 16 kHz PCM up and 24 kHz PCM down. There is no separate STT → LLM → TTS chain. |
| **Code-switched Indic speech** | Hinglish, Odia-English, Hindi and English. Live code-switch pill. Entity-tagged transcripts (buyer, SKU, quantity, ₹). |
| **Regional trade vocabulary** | Fuzzy matching tolerant of romanisation (`sarso tel` ≈ `sarson ka tel` ≈ `सरसों तेल` ≈ `ସୋରିଷ ତେଲ`). Units: bora, katta, peti, carton, tin, quintal, kg, with conversion. |
| **Pre-dispatch credit guardrails** | WARNING if overdue > 30 days or projected utilisation > 85 %. BLOCKED if overdue > 60 days or the limit is exhausted. A BLOCKED buyer can't get credit at all. |
| **Verified overrides** | A risky credit sale needs `override_risk`. For voice sessions the **server** checks that a warning for that buyer was generated, that the model started speaking it, and that the merchant spoke afterwards. A made-up "haan" from the model is refused (`CONFIRMATION_NOT_HEARD` / `EVALUATE_FIRST`). |
| **Real invoice ageing** | Every credit sale gets a due date (buyer terms, or "15 din ke udhaar pe"). Overdue days and amount are computed daily in IST from the oldest unpaid invoice. |
| **Payments** | Applied to the oldest invoice first. **Overpayments are kept as advance** and used first on the next credit sale. |
| **Atomic, idempotent ERP writes** | SQLite transaction covers stock, the immutable ledger entry, the due and the GST invoice. A unique index on `(kind, tool_call_id)`, plus checks in code, means a call Gemini resends after a reconnect is never posted twice. |
| **GST invoices** | GST-inclusive rates, HSN, CGST+SGST within the state, **IGST for out-of-state buyers**, buyer GSTIN, invoice numbers that **restart each financial year** (`BL/2026-27/00001`, IST). |
| **True barge-in** | Gemini `interrupted` flushes the playback ring buffer, and a local VAD ducks the agent instantly. Time to silence is shown on screen. |
| **Cancellation rollback** | On `toolCallCancellation`, a committed dispatch is reversed by a compensating entry. A nudge is cancelled, or marked `RECALL_NEEDED` if it was already delivered. |
| **Voice undo** | "Galti ho gayi, last entry cancel karo" reverses **this counter's** last dispatch only. The ledger history is preserved. |
| **WhatsApp + UPI collections** | Reminder in Hindi, Odia or English, a `upi://pay` intent and a `wa.me` link. An optional webhook can feed a WhatsApp Business bridge. |
| **Owner brief** | IST day: revenue, credit given, collections, nudges, overrides, receivables, overdue, advances, risky buyers, reorder list. |
| **Latency telemetry** | Stopwatch from end of speech to first audio byte, with p50/p90. Per-tool ms. Token and cost estimate (prices from config). |
| **Acoustic resilience** | WebRTC NS/AEC/AGC, a 100 Hz high-pass filter, an optional noise gate, and tuned server VAD. A built-in **synthetic mandi-noise injector** lets you demo robustness live. |
| **Long shifts** | Context-window compression, plus session resumption across Gemini `goAway` and dropped connections. |
| **Bring your own key** | Visitors can paste their own Gemini key (🔑). It stays in their browser and is used only for their session. The predefined keys act as a capped shared demo key, or are switched off entirely with `ALLOW_SHARED_KEY=false`. |
| **Durable storage** | MongoDB (e.g. Atlas free M0) mirrors every change, and the khata is restored on restart or redeploy. |
| **Mobile layout** | On phones and tablets, a bottom bar switches between Voice, Trace and Khata, with a dot when something changes. |
| **Push-to-talk** | For very loud floors: hold the orb (or Space). The server's voice detection is switched off and Gemini takes turn boundaries from `activityStart`/`activityEnd`. Tested with Hindi speech at 5 dB SNR. |
| **Voice state you can see and hear** | The orb is green while listening, amber while thinking or checking the khata, indigo while speaking, and red on barge-in. It pulses with whoever is talking. Sound cues mark "listening", "heard you", "dispatched" and "credit risk", so the merchant never has to look. |
| **Acoustic meter** | Live mic level, noise floor, SNR and a voice-confidence estimate; a mandi-noise injector for demos. |
| **Try-saying pills** | One tap sends a scripted turn (risky order, correction + UPI, Odia-English order, owner brief) into the live session, so a judge can test without speaking. |
| **Cost & time saved** | Header pill: AI cost from real token usage, voice actions, cost per action vs. the manual baseline, time saved, and implied gross margin at ₹499/seat. |
| **Show the slip (vision)** | Photo of a handwritten kaccha slip (image + text in one turn), or a live camera at ~1 fps (`realtimeInput.video`). Tested: a handwritten slip was read correctly (buyer, 6 bora basmati, 2 katta toor dal, udhaar), both lines posted, total ₹29,600. |
| **Ignores side-talk** | `proactivity.proactiveAudio`, plus a prompt rule, plus a relay guard that drops spoken meta-replies ("No response needed") before they reach the speaker. Tested with "छोटू, पीछे वाला शटर खोल!": no tool call in any run. |
| **Smart credit split** | When a credit order exceeds the remaining limit, `evaluate_credit_and_stock` returns `split_option` (e.g. 5 cartons on khata ₹4,600 + 45 paid now ₹41,400), and the agent offers it. |
| **Margin guard** | A spoken rate below the SKU floor (`rate` argument) returns `PRICE_BELOW_FLOOR`. Committing needs `override_price`, verified the same way as credit overrides. |
| **Live draft diff** | The order card shows ~~50 carton~~ → **20 carton** when the merchant corrects mid-sentence. |
| **WhatsApp + UPI QR + voice note** | Reminder in the buyer's language, a scannable UPI QR (zero-dependency encoder in `public/qr.js`, verified by decoding with macOS CoreImage), and a Gemini-TTS voice note (`/api/nudges/:id/voice`). |
| **Bill slip** | 🧾 on every ledger dispatch: view, print (thermal width) or share on WhatsApp. |
| **Restock by voice** | The brief includes `restock_suggestions`; `place_restock_order` (voice or button) creates a purchase order with a ready-to-send distributor message. |
| **Landing + onboarding** | `/` explains the product. `/start` is a demo sign-in: name, counter, reply language, talk mode, a **mic and noise check** that recommends push-to-talk when it's loud, and an optional own key. |

## Architecture

```
Browser (public/)                      Node server (server/)                              Google
┌────────────────────────────┐ WS /live ┌──────────────────────────────────┐   WSS     ┌──────────────────┐
│ Mic → WebRTC NS/AEC/AGC    │─binary─► │ gemini/liveRelay.js              │ ───────►  │ Gemini Live API  │
│ → HPF 100 Hz → worklet     │ PCM 16k  │ • key in x-goog-api-key header   │ realtime  │ gemini-3.8-live  │
│ 20 ms frames + local VAD   │          │ • own key (BYOK) or capped shared│ Input     │                  │
│                            │◄─binary─ │ • VAD, transcripts, compression, │ ◄───────  │ audio, toolCall, │
│ 24 kHz ring-buffer player  │ PCM 24k  │   resumption, key failover       │           │ interrupted,     │
│ flush on `interrupted`     │◄─JSON──  │ • toolCall → rules engine (ms)   │ toolResp. │ toolCallCancel.  │
│ latency stopwatch, 🔑 BYOK │          │ • cancellation → rollback        │ ───────►  └──────────────────┘
│                            │          ├──────────────────────────────────┤
│ 3-zone Command Center      │◄─SSE───  │ erp/rulesEngine.js  guardrails   │
│ /status.html               │          │ erp/store.js  SQLite (ACID)      │──outbox──► MongoDB (durable)
└────────────────────────────┘          └──────────────────────────────────┘  triggers   restore on boot
```

- **Working store:** `node:sqlite` gives real `BEGIN/COMMIT/ROLLBACK` transactions and microsecond reads, which keeps tool calls in the millisecond range.
- **Durable store:** SQLite triggers queue every changed row in an `outbox` table. A debounced flusher upserts or deletes the matching MongoDB documents. On boot, if MongoDB has data, the working store is restored from it. Shutdown does a final flush.
- **Dependencies:** one, the official `mongodb` driver. Everything else is built in: `node:http`, `node:sqlite`, the `WebSocket` client, a hand-written RFC 6455 server with payload caps, a flood guard and idle timeouts, and a vanilla-JS frontend with AudioWorklets.

### Project layout

```
server/
  index.js                    HTTP: static, REST, SSE, /live upgrade, /healthz, /api/status, /api/restart, key verify
  lib/env.js  lib/time.js     config; IST dates & financial year
  lib/ws.js   lib/ratelimit.js  WebSocket server (caps, flood guard, heartbeat); rate limits, origin check
  lib/ops.js                  status, Gemini key probe, crash guards, graceful shutdown, restart cooldown
  gemini/liveRelay.js         Gemini Live session relay, BYOK, caps, tool dispatch, barge-in, rollback, resumption
  gemini/toolDeclarations.js  8 function declarations
  gemini/systemPrompt.js      vernacular persona + strict numeric grounding + order workflow
  erp/store.js                SQLite schema (ageing, advances, outbox triggers), transactions
  erp/persistence.js          MongoDB mirror + restore
  erp/rulesEngine.js          deterministic tools & guardrails
  erp/fuzzy.js  erp/format.js vernacular matching; ₹, GST invoice (CGST/SGST/IGST), UPI, WhatsApp templates
public/                       Command Center, audio worklets, code-switch detector, status page
test/                         rules · ledger correctness · live loop vs mock Gemini · MongoDB persistence
.github/workflows/test.yml    CI: npm test against a MongoDB service container
```

### Tools exposed to Gemini

| Tool | Behaviour |
|---|---|
| `evaluate_credit_and_stock` | Read-only. Resolves the buyer, SKU and unit. Returns stock, value, due, overdue amount and days, advance, limit, projected utilisation, risk flag, reasons, suggested UPI collection (rounded up to ₹1,000), and a `draft_id` |
| `commit_khata_dispatch` | Atomic dispatch + khata + GST invoice + due date. Enforces the guardrails and the verified override. Idempotent per call |
| `send_whatsapp_upi_nudge` | Vernacular reminder + UPI intent + WhatsApp link. Idempotent per call |
| `record_payment` | Oldest-invoice-first allocation, overpayment kept as advance, matching nudge marked PAID |
| `reverse_dispatch` | Undo through a compensating entry; this counter's entries only |
| `get_daily_executive_brief`, `get_buyer_khata`, `get_stock` | Summaries and lookups |

## Quick start

```bash
git clone https://github.com/SagarSwain05/BolLedger.git && cd BolLedger
npm ci
cp .env.example .env          # optional: GEMINI_API_KEYS, MONGODB_URI
npm start                     # → http://localhost:8080
npm test                      # set MONGODB_TEST_URI to also run the MongoDB test
```

Open it in Chrome or Edge, tap the mic orb and allow the microphone. Without any server key, click **🔑** and paste your own
Gemini key. The **Offline console** (centre column) runs every tool without voice.

Key settings (see `.env.example` for all):

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEYS` | none | Predefined shared demo keys (round-robin + failover) |
| `ALLOW_SHARED_KEY` | `true` | `false` makes visitors bring their own key |
| `GEMINI_LIVE_MODEL` | `gemini-3.8-live` | `gemini-4-live` is also verified: ~0.3 s faster, equally grounded |
| `MONGODB_URI` / `MONGODB_DB` | none / `bolledger` | Durable storage. Without it, data resets on restart |
| `KEEP_ALIVE` | `false` | `true` keeps a free instance awake (uses free hours) |
| `MAX_SHARED_SESSIONS`, `MAX_SESSIONS_PER_IP`, `SHARED_SESSION_MAX_MIN` | 3 / 2 / 15 | Shared-key abuse limits |
| `WRITES_PER_MIN`, `SESSION_STARTS_PER_MIN`, `RESTART_COOLDOWN_SEC` | 60 / 6 / 120 | Rate limits |
| `PRICE_*`, `USD_INR` | 3 / 12 / 0.5 / 2, 85 | UI cost estimate |

## Deployment (Render free tier)

`render.yaml` defines a free web service: Node 24, health check `/healthz`, auto-deploy on push to `main`, keep-alive off.

1. In Render, choose **New → Blueprint**, select this repo, and set the secrets `GEMINI_API_KEYS` and `MONGODB_URI`.
2. **Region matters:** the Gemini API rejects requests from Render's **Singapore** region ("User location is not supported").
   Use **Frankfurt** (as configured), Oregon, Ohio or Virginia. `/status.html` shows the exact per-key error.
3. For MongoDB Atlas M0, allow access from `0.0.0.0/0` (Render free instances have no fixed IP). Use a database user with access to one database only.

### Status, restart, idling

| | |
|---|---|
| `GET /healthz` | Liveness. Render restarts the service if it fails |
| `GET /api/status` | Uptime, version, memory, live sessions (shared/own key), Gemini reachability per key (by position only, no key material), storage sync state, latency, recent errors |
| `/status.html` | Dashboard with a **Restart now** button. No token; global cooldown plus a per-IP limit |
| Idle | The service sleeps after ~15 min without traffic and the next request wakes it. The khata survives because it is restored from MongoDB |
| Crash | Records the error, tells live clients to reconnect, flushes to MongoDB, exits non-zero. Render restarts it |

## Security model (public demo, no login)

- **Origin checks:** state-changing requests and `/live` accept only same-origin browsers (or `ALLOWED_ORIGINS`). Cross-site pages can't drive them.
- **Rate limits:** per-IP limits on writes, session starts, key checks, resets and restarts. Restart also has a global cooldown.
- **Shared-key limits:** concurrent and per-device caps plus a session time limit. A visitor's own key has no shared cap.
- **Key handling:** Gemini keys travel in the `x-goog-api-key` header, never in URLs. Visitor keys are held only in memory for the session, are never stored or logged, and are never echoed back. `/api/status` exposes no key material.
- **WebSocket:** 256 KB payload cap, 200 messages/s flood guard, 90 s idle timeout with heartbeat.
- **Not included:** user accounts. Anyone with the URL can use the shared demo ledger, which is intended for a judged demo. A production deployment would add merchant login and a ledger per tenant (see `TASKS.md`).

## 60-second demo script

1. Set **Inject mandi noise** to ~40 %. Say: *"Bhai, Gupta Stores ke liye 50 carton sarso tel pack kar do, aur unke khata mein daal do."*
   The agent warns: ₹45,000 is 32 days overdue against a ₹50,000 limit. Credit or UPI link first?
2. Interrupt: *"Ruko ruko, 50 nahi, sirf 20 carton karo, aur ₹20,000 ka UPI link WhatsApp pe bhej do."* Audio stops, the server verifies the
   confirmation, and two parallel tools run: stock 120 → 100, khata +₹18,400 (due in 15 days), WhatsApp card.
3. *"Aaj ka total hisaab aur low-stock alert batao."* The agent speaks the brief; sugar is flagged.
4. Click **Simulate buyer paid**. The payment settles the oldest invoice first, and overdue drops live.

## How it was verified (real audio, not just text)

- **Real audio through the server:** macOS TTS (Hindi "Lekha", Indian-English "Rishi") produced the merchant's lines. Brown noise and truck horns were mixed in at **10 dB SNR** (and 5 dB for push-to-talk), and the result was streamed as live 20 ms PCM frames. The barge-in line was streamed *over* the agent's spoken warning.
- **Real browser:** headless Chrome ran `/app` with the synthesized speech as its **fake microphone**, driven over the DevTools protocol. That run exercised the AudioWorklets, local VAD, orb states, transcripts, tool trace, latency and cost UI end to end.
- **Results:**
  - Hindi transcribed word-for-word.
  - Barge-in fired 0.3 s after the merchant started talking; the agent went silent 166 ms after that.
  - The corrected order was committed without asking again.
  - Turn latency was 1.1–2.1 s from end of speech, and Gemini cost about ₹0.34 per voice action.
- **NON_BLOCKING tools:** an A/B test on `gemini-3.8-live` showed no latency gain, and the agent went silent after tool calls, so they stay off.
- **Affective dialog:** `enableAffectiveDialog` is accepted in setup, but every session then fails with "session not found or expired" (both `gemini-3.8-live` and `gemini-4-live`, `v1beta` and `v1alpha`). It is off by default (`GEMINI_AFFECTIVE_DIALOG`). Tone adaptation (terse when rushed, firm on credit risk) is done in the system prompt.
- **Proactive audio:** on (`GEMINI_PROACTIVE_AUDIO`). Off-target speech never caused an action in testing. The model occasionally still emits a short reply; the relay holds the first ≤300 ms of each turn and drops it if it is a meta-reply, so it doesn't reach the merchant.

## Measured results

Real `gemini-3.8-live` runs (typed turns, so the timing excludes the VAD silence window):

| Turn | Tools | Tool exec | First audio after turn sent |
|---|---|---|---|
| Order + risk check | `evaluate_credit_and_stock` | 6–12 ms | 1.4–1.6 s (includes the tool round-trip) |
| Correction + dispatch + UPI | `commit_khata_dispatch` ∥ `send_whatsapp_upi_nudge` | 5 ms / 2 ms | 1.5–1.8 s |
| Owner brief | `get_daily_executive_brief` | 24–117 ms | 1.3–1.4 s |

For voice turns, the on-screen latency also includes `GEMINI_VAD_SILENCE_MS` (650 ms).

## Commercial viability

- **Pricing:** ₹499/month per counter seat. Gemini audio cost per voice transaction is roughly ₹0.30–0.40, so margins stay high at about 40 transactions a day.
- **Customer ROI:** a credit check drops from minutes to one voice turn, nightly reconciliation goes away, and pre-dispatch guardrails reduce bad-debt leakage.
- **Fintech upside:** a verified, voice-logged B2B cashflow ledger with invoice ageing is underwriting data for NBFC working-capital loans.

Market-size and leakage figures in the pitch come from the problem brief, not from measurements made by this project.
