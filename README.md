# BolLedger

**Autonomous vernacular supply-chain and working-capital voice agent for Indian MSMEs, built on the Gemini Live API.**

A wholesale merchant talks hands-free in a noisy godown, in Hinglish, Odia-English, Hindi or English.
In one interruptible conversation BolLedger checks the buyer's credit risk and warehouse stock, warns before
extending risky *udhaar*, posts the dispatch to the *khata* atomically, generates a GST slip, and sends a
WhatsApp UPI payment link in the buyer's language.

> Track 4, Open Innovation: Real-World Voice AI with Google Gemini

**Live app:** https://bolledger-app.onrender.com · **Server status:** https://bolledger-app.onrender.com/status.html

---

## The problem

Wholesale mandis and B2B kirana distributors run on verbal *udhaar* and handwritten *kaccha* slips. Merchants
extend fresh credit to buyers who are already overdue, because checking the ledger mid-deal is too slow. Then they
spend hours every night re-typing slips into accounts. Their hands are busy, the floor is loud, and the
software assumes English keyboard fluency.

## What BolLedger does

```
Merchant: "Bhai, Gupta Stores ke liye 50 carton sarso tel pack kar do, aur unke khata mein daal do."
  🔧 evaluate_credit_and_stock(buyer="Gupta Stores", sku="sarso tel", qty=50, unit="carton")  → RISK_WARNING (8 ms)
Agent:    "Gupta Stores ka ₹45,000 due hai aur 32 days overdue hai. Credit limit ₹50,000 hai aur ye order
           ₹46,000 ka hai. Kya udhaar par dispatch karein ya pehle UPI link bheju?"

Merchant (interrupting): "50 nahi, sirf 20 carton karo credit pe, aur 20,000 ka UPI link WhatsApp pe bhej do."
  🔧 commit_khata_dispatch(BUY-01, SKU-OIL-15, 20, credit, override_risk=true) → COMMITTED (5 ms)
  🔧 send_whatsapp_upi_nudge(BUY-01, 20000)                                    → SENT (2 ms)   [parallel]
Agent:    "20 carton mustard oil dispatch kar diya hai. Stock ab 100 cartons bache hain aur khata amount
           ₹63,400 ho gaya hai. ₹20,000 ka UPI link WhatsApp par bhej diya hai."

Merchant: "Aaj ka total hisaab aur low-stock alert batao."
  🔧 get_daily_executive_brief() → OK
Agent:    "Aaj ka total revenue ₹18,400 hai, saara credit par gaya hai. Collections abhi tak zero hai aur
           Sugar ke 22 bore bache hain, threshold 25 hai."
```

*This is a real transcript from `gemini-3.8-live` through this codebase. Every number spoken came from a tool result.*

## Features

| Capability | How |
|---|---|
| **Native audio-to-audio** | Gemini Live `BidiGenerateContent` over WebSocket, with 16 kHz PCM up and 24 kHz PCM down. There is no separate STT → LLM → TTS chain. |
| **Code-switched Indic speech** | Hinglish, Odia-English, Hindi and English. Live code-switch detector pill. Entity-tagged transcripts (buyer, SKU, quantity, ₹). |
| **Regional trade vocabulary** | Fuzzy matching tolerant of romanisation (`sarso tel` ≈ `sarson ka tel` ≈ `सरसों तेल` ≈ `ସୋରିଷ ତେଲ`). Unit families: bora, katta, peti, carton, tin, quintal, kg, with conversion (2 quintal of rice = 8 bora). |
| **Pre-dispatch credit guardrails** | Deterministic rules engine. WARNING if overdue > 30 days or projected utilisation > 85 %. BLOCKED if overdue > 60 days or the limit is exhausted. A WARNING buyer needs explicit merchant confirmation. A BLOCKED buyer can't get credit at all. |
| **Atomic ERP mutation** | SQLite transaction covers stock decrement, the immutable ledger entry, the due update and the GST invoice. It refuses to oversell, and a refused order makes no partial writes. |
| **True barge-in** | Gemini `interrupted` flushes the playback ring buffer, and a local VAD ducks the agent instantly. The time from your speech onset until the agent is silent is shown on screen. |
| **Tool-call cancellation rollback** | On `toolCallCancellation`, any committed dispatch is reversed by a compensating ledger entry, and any WhatsApp nudge is cancelled. |
| **Voice undo** | "Galti ho gayi, last entry cancel karo" calls `reverse_dispatch`. The ledger history is preserved. |
| **WhatsApp + UPI collections** | Polite reminder in Hindi, Odia or English, a `upi://pay` intent and a `wa.me` deep link. An optional webhook can feed a WhatsApp Business bridge. |
| **GST slip** | GST-inclusive wholesale rate, back-calculated taxable value, CGST/SGST split, HSN, FY invoice numbering. |
| **End-of-day owner brief** | Revenue, credit given, collections, nudges, risk overrides, receivables, risky buyers, reorder list. Spoken and shown as a card. |
| **Latency telemetry** | Stopwatch from end of speech to first audio byte, with p50/p90 in the header. Per-tool execution time in ms. Token usage and cost estimate. |
| **Acoustic resilience** | WebRTC noise suppression, echo cancellation and AGC, a 100 Hz high-pass filter, an optional noise gate, and tuned server VAD (high start sensitivity, low end sensitivity, 650 ms silence). A built-in **synthetic mandi-noise injector** (crowd, engine, horns) lets you demo robustness live. |
| **Long shifts** | Context-window compression (sliding window), plus session resumption across Gemini `goAway` and dropped connections. |
| **Multiple API keys** | Round-robin across keys, with automatic failover when a key hits quota or auth errors. |
| **Operations** | `/healthz`, `/api/status`, a live status page, a token-protected restart, crash-safe auto-restart, graceful shutdown, and a free-tier keep-alive. |

## Architecture

```
Browser (public/)                      Node server (server/)                          Google
┌────────────────────────────┐ WS /live ┌──────────────────────────────┐   WSS     ┌──────────────────┐
│ Mic → WebRTC NS/AEC/AGC    │─binary─► │ gemini/liveRelay.js          │ ───────►  │ Gemini Live API  │
│ → HPF 100 Hz → worklet     │ PCM 16k  │ • API keys stay server-side  │ realtime  │ gemini-3.8-live  │
│ 20 ms frames + local VAD   │          │ • setup: VAD, transcription, │ Input     │                  │
│                            │◄─binary─ │   compression, resumption    │ ◄───────  │ audio, toolCall, │
│ 24 kHz ring-buffer player  │ PCM 24k  │ • toolCall → rules engine    │           │ interrupted,     │
│ flush on `interrupted`     │◄─JSON──  │   in-process (≈1–25 ms)      │ toolResp. │ toolCallCancel.  │
│ latency stopwatch          │          │ • cancellation → rollback    │ ───────►  └──────────────────┘
│                            │          ├──────────────────────────────┤
│ 3-zone Command Center      │◄─SSE───  │ erp/store.js (node:sqlite)   │
│ /status.html               │          │ khata · inventory · ledger · │
└────────────────────────────┘          │ nudges · tool audit · latency│
                                        └──────────────────────────────┘
```

**Zero npm dependencies.** Node ≥ 22.13: `node:http`, `node:sqlite` (ACID), the built-in `WebSocket` client,
a hand-written RFC 6455 WebSocket server (`server/lib/ws.js`) and a vanilla-JS frontend with AudioWorklets.

### Command Center (single screen)

| Zone | Contents |
|---|---|
| **Left (30%): Acoustic & latency** | Mic orb with live waveform, ⚡ latency badge (p50/p90), barge-in stop time, language/code-switch pill, VAD state, noise controls, entity-tagged dual-stream transcript, typed-input fallback |
| **Centre (35%): Gemini reasoning** | Draft-order card (discarded on barge-in), vertical tool-call timeline with the JSON arguments Gemini extracted, guardrail decision, status and ms; offline console |
| **Right (35%): Live ERP** | Khata table (limit, due, utilisation bar, overdue, SAFE/WARNING/BLOCKED, flash on change), stock (low-stock badges), ledger, WhatsApp preview with UPI link, GST slip, owner brief |

### Project layout

```
server/
  index.js                 HTTP server: static, REST, SSE, /live upgrade, /healthz, /api/status, restart
  lib/env.js               .env loader + config (no dotenv)
  lib/ws.js                RFC 6455 WebSocket server (no ws)
  lib/ops.js               status, Gemini key check, crash guards, graceful shutdown, keep-alive
  gemini/liveRelay.js      Gemini Live session relay, tool dispatch, barge-in, rollback, resumption, key failover
  gemini/toolDeclarations.js  8 function declarations
  gemini/systemPrompt.js   vernacular persona + strict numeric grounding + order workflow
  erp/store.js             SQLite schema, transactions, snapshot
  erp/rulesEngine.js       deterministic tools & guardrails
  erp/fuzzy.js             vernacular name/alias/unit resolution
  erp/format.js            ₹ formatting, GST invoice, UPI intent, WhatsApp templates
  erp/seedData.js          5 buyers, 6 SKUs (Odisha / Hindi-belt wholesale)
public/
  index.html, styles.css, app.js   Command Center
  audio.js, audio/*.js             capture & playback worklets, mandi-noise injector
  lang.js                          code-switch detector + entity tagging
  status.html                      server status & restart
test/                     rules tests + end-to-end live loop against a mock Gemini server
```

### Tools exposed to Gemini

| Tool | Behaviour |
|---|---|
| `evaluate_credit_and_stock` | Read-only. Resolves the buyer, SKU and unit. Returns stock, order value, due, overdue days, limit, projected utilisation, risk flag, reasons, suggested UPI collection |
| `commit_khata_dispatch` | Atomic dispatch + khata + GST slip. Enforces the guardrails |
| `send_whatsapp_upi_nudge` | Vernacular reminder + UPI intent + WhatsApp link |
| `get_daily_executive_brief` | End-of-day aggregates |
| `record_payment` | Money received; reduces the due and clears overdue when fully paid; marks the matching nudge PAID |
| `reverse_dispatch` | Voice undo through a compensating entry |
| `get_buyer_khata` / `get_stock` | Balance and stock questions |

## Quick start

```bash
git clone https://github.com/SagarSwain05/BolLedger.git && cd BolLedger
cp .env.example .env          # set GEMINI_API_KEYS (one or more, comma-separated)
npm start                     # → http://localhost:8080
```

Open it in Chrome or Edge, tap the mic orb and allow the microphone. With no key, the **Offline console**
(centre column) runs every tool through REST, so the ERP, guardrails, GST slip and WhatsApp flow can still be demoed.

```bash
npm test        # 16 tests: rules engine + full live loop against a mock Gemini Live server
npm run reset   # restore seed data
```

### Configuration (`.env`)

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEYS` | none | Comma-separated keys (round-robin + failover). `GEMINI_API_KEY` also works |
| `GEMINI_LIVE_MODEL` | `gemini-3.8-live` | Also verified: `gemini-4-live` |
| `GEMINI_VOICE` | `Aoede` | Prebuilt voice |
| `GEMINI_VAD_SILENCE_MS` | `650` | End-of-speech silence; lower = faster, higher = fewer cut-offs |
| `GEMINI_NON_BLOCKING_TOOLS` | `false` | Async function calling for read-only tools |
| `ADMIN_TOKEN` | none | Enables `POST /api/admin/restart` and the Restart button |
| `KEEP_ALIVE` | `false` | Self-ping `/healthz` every 10 min so a free instance doesn't sleep |
| `BOLLEDGER_DB` | `data/bolledger.db` | SQLite path |
| `MERCHANT_*`, `WHATSAPP_WEBHOOK_URL` | demo values | Invoice and UPI identity, optional WhatsApp bridge |

## Deployment (Render free tier)

The repo includes a `render.yaml` blueprint: a free web service in Singapore running Node 24, with health check `/healthz`
and auto-deploy on push to `main`.

> **Region matters:** the Gemini API rejects requests from Render's **Singapore** region ("User location is not
> supported"). Use **Frankfurt** (as in `render.yaml`), Oregon, Ohio or Virginia. `/status.html` shows the exact per-key error if this happens.

1. In Render, choose **New → Blueprint** and select this repo (or create a Web Service: build `npm install`, start `npm start`).
2. Set the secret `GEMINI_API_KEYS`. `ADMIN_TOKEN` is generated automatically; copy it from the dashboard.
3. Open `https://<service>.onrender.com`. Render gives you HTTPS, which browsers require for microphone access.

### Server status & restart

| Endpoint | Use |
|---|---|
| `GET /healthz` | Liveness probe. Render restarts the service if it fails |
| `GET /api/status` | Uptime, version (git SHA), memory, live sessions, Gemini reachability per key, ledger counts, latency p50/p90, recent errors. Add `?refresh=1` to re-check Gemini |
| `/status.html` | Status dashboard (auto-refresh 5 s) with a **Restart now** button |
| `POST /api/admin/restart` | Header `x-admin-token: <ADMIN_TOKEN>`. Exits with code 1 and the host restarts the process |

Crash handling: an uncaught exception records the error, tells live clients to reconnect, and exits non-zero so Render restarts the service.
On SIGTERM (redeploy) the server shuts down gracefully.

**Free-tier caveats:** the instance sleeps after 15 min idle unless `KEEP_ALIVE=true` (one always-on service fits in
Render's 750 free hours/month). The disk is ephemeral, so the SQLite ledger reseeds on every deploy or restart, which suits
a demo. For production, attach a persistent disk or move to Postgres.

## 60-second demo script

1. Set **Inject mandi noise** to ~40 %. Say: *"Bhai, Gupta Stores ke liye 50 carton sarso tel pack kar do, aur unke khata mein daal do."*
   The agent warns: 120 in stock, but ₹45,000 is 32 days overdue against a ₹50,000 limit. Credit or UPI link first?
2. While it is still talking, say: *"Ruko ruko, 50 nahi, sirf 20 carton karo, aur ₹20,000 ka UPI link WhatsApp pe bhej do."*
   Audio stops and the barge-in time appears. Two parallel tools run: stock 120 → 100, khata +₹18,400, WhatsApp card.
3. *"Aaj ka total hisaab aur low-stock alert batao."* The agent speaks the brief and the Owner brief tab fills; sugar is flagged.
4. Click **Simulate buyer paid** on the WhatsApp card. The due drops and the risk badge updates live.

## Measured results

Real `gemini-3.8-live` runs through this codebase (typed turns, so the timing excludes the VAD silence window):

| Turn | Tools | Tool exec | First audio after turn sent |
|---|---|---|---|
| Order + risk check | `evaluate_credit_and_stock` | 8 ms | 1.46 s (includes the tool round-trip) |
| Correction + dispatch + UPI | `commit_khata_dispatch` ∥ `send_whatsapp_upi_nudge` | 5 ms / 2 ms | 1.51 s |
| Owner brief | `get_daily_executive_brief` | 24 ms | 1.33 s |

`gemini-4-live` was ~0.3 s faster (0.99–1.28 s) and equally grounded; switch with `GEMINI_LIVE_MODEL=gemini-4-live`.
The deployed instance (Render Frankfurt) measured 1.36–1.77 s for the same turns. For voice turns the on-screen
latency also includes `GEMINI_VAD_SILENCE_MS`.

## Commercial viability

- **Pricing:** ₹499/month per counter seat (SaaS). Gemini audio cost per voice transaction is roughly ₹0.30–0.40, which leaves high gross margin at ~40 transactions/day.
  The token pill in the header estimates live cost; prices are set in `public/app.js`.
- **Customer ROI:** credit check drops from 3–5 minutes (calling the accountant) to one voice turn. Nightly reconciliation goes away because the ledger is written in real time.
  Pre-dispatch guardrails target bad-debt leakage.
- **Fintech upside:** a verified, voice-logged B2B cashflow ledger is underwriting data for NBFC working-capital lending.

## Limits

- Delivering WhatsApp messages needs a WhatsApp Business API bridge (`WHATSAPP_WEBHOOK_URL`). Out of the box you get a ready-to-send `wa.me` link and a UPI intent; there's no QR image.
- Prices in the seed data are GST-inclusive wholesale rates (20 × ₹920 = ₹18,400 khata amount).
- Market-size and leakage figures in the pitch come from the problem brief, not from measurements made by this project.
