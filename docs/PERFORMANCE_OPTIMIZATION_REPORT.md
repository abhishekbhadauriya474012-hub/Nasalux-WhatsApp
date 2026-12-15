# Nasalux WhatsApp Performance Optimization Report

**Date:** 2026-12-14  
**Scope:** End-to-end latency investigation, real-time SSE dashboard push, Cloudflare Queue polling & cost optimization, outbound flush decoupling, and latency instrumentation (`D:\AI-Projects\Nasalux-WhatsApp`).  
**Safety Compliance:** Zero live Meta sends, zero Cloudflare Worker/queue modifications, zero live database reads/edits, and zero credential exposure. Pre-optimization source snapshot archived at `backups/source-pre-opt-2026-12-14/`.

---

## 1. Executive Summary & Observed Incident Root Causes (2026-12-14)

Live staging timestamps observed on 2026-12-14 showed five specific jumps across the order confirmation lifecycle:

| Interval | Observed Duration | Classification & Root Cause |
| --- | --- | --- |
| `17:48:12` Order created → `17:48:14` Meta API accepted | **2s** | **[Verified]** `createOrder` (`src/orderService.ts`) inserts `order_confirmation_v1` as `QUEUED`. `/staging/sample` calls `tick()`, which first ran an empty Cloudflare Queue `/pull` RTT before `flush()` posted to Meta Graph API and set `sent_at` after Meta returned `200`. |
| `17:48:14` Meta accepted → `17:49:07` Delivery recorded | **53s** | **[Verified timestamp semantics / Pending live verification for external vs queue split]** `public/app.js` renders `msg.deliveredAt`, which `src/integrations/whatsappAdapter.ts` sets via `parseMetaTimestamp(st.timestamp, receivedAt)` (Meta's own `status.timestamp`), whereas `timeline_events.created_at` and `webhook_events.received_at` record local drain time (`getNowIso(db)`). Because both template deliveries took ~52–53s despite random 15s poll phase, external Meta delivery/status emission latency is **[Suspected]** to dominate `sent_at → st.timestamp`, while queue polling adds `0–15s` to local processing. |
| `17:49:10` Customer pressed Confirm → `17:49:23` Local processed | **13s** | **[Verified]** Cloudflare Edge (`deploy/whatsapp-edge/worker.mjs`) sealed and queued the tap immediately; the local staging poller (`src/stagingServer.ts`) ran fixed `setInterval(cycle, 15000)`, adding a `0–15s` polling wait before `cloudflareInbox()` pulled the event. |
| `17:49:23` Local processed → `17:49:38` Confirmation receipt API accepted | **15s** | **[Verified code bug / Suspected trigger]** `handleWhatsAppButtonTap` committed `order_confirmed_v1` (`QUEUED`) at `17:49:23` inside `drainInbox()`, so `flush()` in the same `tick()` should have sent it immediately. However, `src/staging.ts` had `if (drainInbox && !await drainInbox()) return;` **before** `await flush()`, and `src/integrations/cloudflareQueue.ts` always issued a post-ack page-1 `/pull` returning `false` whenever `rows.length === 0 && message_backlog_count > 0` (or throwing on batch retry). That aborted `tick()` before `flush()`, stalling the receipt for one full `15,000 ms` poll interval until `17:49:38`. |
| `17:49:38` Receipt API accepted → `17:50:30` Receipt delivered | **52s** | **[Verified timestamp semantics / Pending live verification for external vs queue split]** Same mechanism as the `53s` gap: `delivered_at` records Meta's `st.timestamp`; external WhatsApp delivery latency cannot be eliminated locally, though local visibility and webhook drain now run in `~2s` active polling. |

Additional systemic bottlenecks identified and fixed:
- **Frontend fixed polling (`3s`/`5s`/`10s`) + full-DOM re-renders:** Unconditional `5s` live chat poll, `10s` inbox poll, and `3s` `/staging/status` poll with no background list updates and full `innerHTML = ''` rebuilds (`public/app.js`, `src/staging.ts`).
- **Full-table `messages` scan in `listOrders()` (`src/orderService.ts`):** Scanned and JSON-parsed every historical `messages` row on every `GET /api/orders`.

---

## 2. Implemented Architecture & Optimizations

1. **Decoupled Outbound Flush & Coalescing (`src/staging.ts`, `src/stagingServer.ts`) — [Verified]**
   - Removed the `drainInbox()` gate on `flush()`: `flush()` **always runs** even when `drainInbox()` reports `message_backlog_count > 0`. Only `runSchedulerTick()` (automated reminders) remains gated on a clean inbox drain.
   - Added `WeakMap<DatabaseSync, Promise<void>>` single-flight coalescing (`rerunFlush`) wired to `RealtimeHub.onFlushRequested()`, so concurrent calls never drop outbound sends (`POST /api/orders`, `/staging/sample`, `/staging/retry`).
2. **Adaptive Cloudflare Queue Polling & Early Batch Break (`src/integrations/cloudflareQueue.ts`, `src/stagingServer.ts`) — [Verified]**
   - Added early exit when `rows.length < 25 && backlogCount === 0`, eliminating the wasted extra empty `/pull` on every non-empty batch.
   - Replaced fixed `15,000 ms` polling with adaptive `setTimeout` intervals: `2,000 ms` active (`QUEUED` outbound rows, `backlogCount > 0`, or `< 3 min` since activity), `5,000 ms` warm (`3–15 min`), `30,000 ms` → `60,000 ms` idle, plus `5s → 60s` exponential error backoff.
3. **Real-Time SSE Control Plane & Incremental Dashboard (`src/realtime.ts`, `src/app.ts`, `src/staging.ts`, `public/app.js`) — [Verified]**
   - Added `GET /api/events` (behind `/api` cookie auth + `/staging` guards) and `GET /staging/events` (behind `/staging` Basic + localhost guard), with a `250`-event ring buffer, `Last-Event-ID` / `?sinceId=` replay, `resync` event, `15s` heartbeat, and `closeAll()` shutdown cleanup.
   - Upgraded `public/app.js` and `/staging` HTML to `EventSource`, incremental DOM patching (`patchOrderCard`, `upsertWhatsAppMessage`), optimistic `clientRequestId` owner-reply bubbles, `#realtimePill` status (`Live` / `Reconnecting` / `Polling`), and `15s` error-only fallback polling.
4. **SQLite Indexing, Query Optimization & Telemetry (`src/db.ts`, `src/orderService.ts`, `src/realtime.ts`) — [Verified]**
   - Added `idx_messages_queued_outbound` and `latency_traces` table (storing monotonic `performance.now()` durations, zero PII/secrets).
   - Replaced full `messages` scan in `listOrders()` with `MAX(rowid) ... GROUP BY order_id` subqueries.
   - Exposed `GET /api/diagnostics/perf` and per-order `.diagnostics` on `GET /api/orders/:id`.

---

## 3. Before vs After Performance Comparison

*Measured using `scripts/benchmark-latency.mjs` (`25` iterations/suite, isolated `os.tmpdir()` SQLite DB, mocked CF `15 ms` RTT & Meta `40 ms` / `200–350 ms` RTT) and `@verifier`'s multi-tab headless Chrome CDP run (`#81`).*

| Metric | Before (Baseline) | After (Optimized) | Status |
| --- | --- | --- | --- |
| **Confirm receipt under CF `backlog > 0` lag** | **`0/5` flushed in same tick** (`15s` stall in prod) | **`25/25` (100%) flushed in same tick**; P50 `106.84 ms` / P95 `121.01 ms` (local overhead P50 `36.84 ms`) | **Simulated** |
| **CF `/pull` calls per confirmation tick** | `2.00` pulls/tick | **`1.00` pull/tick** (`-50%` active pulls) | **Simulated** |
| **Order create → Meta `SENT` (`15ms` CF + `40ms` Meta)** | Avg `149.24 ms` (P50 `145.97 ms`, P95 `167.01 ms`) | **Avg `82.55 ms` (P50 `79.14 ms`, P95 `89.24 ms`)** (`-44.7%`) | **Simulated** |
| **Order create → Browser SSE `order.updated` push** | `404` (manual refresh / `3s`–`10s` polling) | **P50 `11.80 ms` / P95 `24.57 ms`** (Chrome CDP dual-tab inbound update **`124 ms`**) | **Simulated** |
| **Status update → Dual-tab Chrome UI patch** | Up to `5,000 ms` poll delay | **`49 ms`** across both open tabs | **Simulated** |
| **Owner reply UI feedback (`200–350ms` Meta RTT)** | `381.35 ms` avg (blocked on HTTP + Meta) | **SSE `message.created` P50 `5.75 ms`**, Chrome optimistic bubble **`22 ms`** (draft preserved) | **Simulated** |
| **`listOrders()` (`210` orders)** | Avg `49.29 ms` (P50 `47.92 ms`, P95 `55.14 ms`) | **Avg `39.96 ms` (P50 `38.68 ms`, P95 `46.47 ms`)** (`-18.9%`) | **Simulated** |
| **Inbound webhook poll delay (active window)** | `0–15,000 ms` (avg `7.5 s`) | **`0–2,000 ms` (avg `1.0 s`)** | **Verified** (code) / **Pending live verification** |
| **External Meta delivery (`sent_at → st.timestamp`)** | `52–53 s` observed on 2026-12-14 | Unchanged (external Meta/WhatsApp network) | **Pending live verification** |

---

## 4. Cloudflare Free-Tier & Monthly Cost Analysis

**Official Cloudflare Published Limits (Verified):**
- **Workers Free Plan:** `100,000` Worker requests/day, `10 ms` CPU/invocation.
- **Queues Free Tier:** `10,000` queue operations/day (every write, read, delete, **and every empty `/pull` request** counts as 1 read operation; 24-hour retention).
- **Workers Paid Plan (if Free exceeded):** `$5.00/month` base includes `1,000,000` queue operations/month, then `$0.40` per million additional operations.

**Model Assumptions:** `7` webhooks/order (`sent`, `delivered`, `read` ×2 + confirm tap) × `3` ops/message = `21` message ops/order (`7` Worker reqs/order).

| Daily Volume | Strategy | Poll Ops/Day | Msg + Extra Pull Ops/Day | Total Ops/Day | Free Tier % (`10k/d`) | Fits Free Tier? | Est. Monthly Cost |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| **0 orders (Idle)** | Baseline `15s` fixed | 5,760 | 0 | 5,760 | 57.6% | Yes | $0.00 |
| **0 orders (Idle)** | Naive `1s` fixed | 86,400 | 0 | 86,400 | 864.0% | **No** | $5.64/mo |
| **0 orders (Idle)** | Naive `3s` fixed | 28,800 | 0 | 28,800 | 288.0% | **No** | $5.00/mo |
| **0 orders (Idle)** | **Adaptive `2s/5s/60s` (Implemented)** | **1,440** | **0** | **1,440** | **14.4%** | **Yes** | **$0.00** |
| **10 orders/day** | Baseline `15s` + extra pull | 5,760 | 280 | 6,040 | 60.4% | Yes | $0.00 |
| **10 orders/day** | **Adaptive `2s/5s/60s` (Implemented)** | **2,640** | **210** | **2,850** | **28.5%** | **Yes** | **$0.00** |
| **50 orders/day** | Baseline `15s` + extra pull | 5,760 | 1,400 | 7,160 | 71.6% | Yes | $0.00 |
| **50 orders/day** | **Adaptive `2s/5s/60s` (Implemented)** | **5,910** | **1,050** | **6,960** | **69.6%** | **Yes** | **$0.00** |
| **200 orders/day** | Baseline `15s` + extra pull | 5,760 | 5,600 | 11,360 | 113.6% | **No** | $5.00/mo |
| **200 orders/day** | **Adaptive `2s/5s/60s` (Implemented)** | **13,860** | **4,200** | **18,060** | **180.6%** | **No** | **$5.00/mo** (`541.8k` ops < 1M) |

---

## 5. Automated Verification Summary

- **`npm test`:** **35 / 35 tests passing** across 7 suites (`phase1..6.test.ts`, `whatsappStaging.test.ts`, `perfRegression.test.ts`, `cloudflareQueue.test.mjs`) — **Verified** (`13,895.16 ms`).
- **Headless Chrome CDP (2 tabs):** Live SSE sync (`124 ms` inbound, `49 ms` status, `22 ms` optimistic reply), draft preservation, reconnect recovery (`Live → Reconnecting → Live`), diagnostics zero-PII/secret check, and `/staging/events` verified — **Simulated** (mocked Meta transport).
- **Full breakdown:** See [`docs/PERFORMANCE_TEST_RESULTS.md`](PERFORMANCE_TEST_RESULTS.md) and [`docs/REALTIME_ARCHITECTURE.md`](REALTIME_ARCHITECTURE.md).

---

## 6. Modified & Added Files

- **Backend:** `src/db.ts`, `src/realtime.ts` (new), `src/app.ts`, `src/server.ts`, `src/staging.ts`, `src/stagingServer.ts`, `src/integrations/cloudflareQueue.ts`, `src/integrations/whatsappAdapter.ts`, `src/orderService.ts`, `src/ownerMessaging.ts`, `src/alertService.ts`, `package.json`.
- **Frontend:** `public/index.html`, `public/styles.css`, `public/app.js`.
- **Tests, Benchmarks & Docs:** `tests/perfRegression.test.ts` (new), `scripts/benchmark-latency.mjs` (new), `docs/REALTIME_ARCHITECTURE.md` (new), `docs/PERFORMANCE_OPTIMIZATION_REPORT.md` (new), `docs/PERFORMANCE_TEST_RESULTS.md` (new).
- **Pre-optimization Source Backup:** `backups/source-pre-opt-2026-12-14/` (`73` clean source/config files; zero `.env`, `settings.env`, `*.db*`, or `data/` files).
- **Untouched:** `deploy/whatsapp-edge/**`, `data/**`, `.env`, `settings.env`, `cloudflare.env`.

---

## 7. Remaining External Dependencies

- **Live Meta Cloud API Delivery Timing (`Pending live verification`):** The `52–53s` interval between `sent_at` and Meta's `status.timestamp` is controlled externally by Meta/WhatsApp servers (template delivery / handset receipt). Controlled live instrumentation (`metaAcceptToDeliveredMs` vs `edgeToLocalMs`) will confirm exact split on the next staging test.
- **Controlled Live Staging Run (`Pending live verification`):** Requires operator restart of `Start-Nasalux-3937.cmd` against live `data/staging/` settings and Cloudflare Queue `nasalux-wa-3937`.
- **Shopify Read-Only / Production Webhooks (`Read-only` / `Pending store rollout`):** Shopify order sync runs strictly read-only (`read_orders`); legacy dispatch/Shipeaso integrations (`dispatchProvider`, dispatch gate/handoff) have been removed so the app is dedicated solely to WhatsApp order confirmation and customer support. *(Note: Observed 2026-12-14 benchmark numbers above are unchanged.)*

---

## 8. Rollback Instructions

1. Stop any running Nasalux server or staging process cleanly (`Ctrl+C` / `SIGINT`).
2. Restore source files from `backups/source-pre-opt-2026-12-14/` (`src/`, `public/`, `tests/`, `package.json`) without modifying `data/`, `settings.env`, or `cloudflare.env` (SQLite additions `latency_traces` and `idx_messages_queued_outbound` are backwards-compatible).
3. Run `npm run build` and `npm test` to confirm clean build and baseline test pass.

---

## 9. Manual Live Verification Checklist (`Start-Nasalux-3937.cmd`)

- [ ] **Pending live verification:** Start `Start-Nasalux-3937.cmd`, open `http://127.0.0.1:3110` in two browser tabs, confirm `#realtimePill` shows **Live**.
- [ ] **Pending live verification:** Create one staging test order and verify initial template is accepted by Meta immediately and appears in both tabs without manual refresh.
- [ ] **Pending live verification:** Tap **Confirm order** on WhatsApp; check `#perfDiagnosticsFoldout` and `#orderDiagnosticsFoldout` to confirm `localProcessToReceiptAcceptMs < 2s` (no 15s stall) and observe separated `metaAcceptToDeliveredMs` vs `edgeToLocalMs`.
- [ ] **Pending live verification:** Leave idle for 15+ min and confirm Cloudflare Queue metrics reflect low idle polling (`30s`–`60s`) with `0` backlog errors.

---

## 10. Owner Summary (Hinglish)

- **Purani problem kahan thi:**
  1. **15s confirmation receipt delay (`17:49:23 → 17:49:38`):** Jab customer ne "Confirm order" dabaya, local server ne message queue mein daal diya, par Cloudflare queue check ne `backlog > 0` dikhakar `flush()` ko skip kar diya — isliye receipt ko agle `15s` cycle ka wait karna pada. Ab `flush()` hamesha turant chalta hai (**25/25 test runs mein same tick mein send**).
  2. **13s button tap delay (`17:49:10 → 17:49:23`):** Cloudflare queue polling fixed `15s` par thi. Ab active orders ke waqt polling **`2s`** par chalti hai aur idle time mein **`30s–60s`** par chali jaati hai — taaki speed fast rahe aur Cloudflare Free Tier (`10,000 ops/day`) ke andar **₹0/month** cost rahe.
  3. **52–53s delivery gap (`17:48:14 → 17:49:07` aur `17:49:38 → 17:50:30`):** Ye timestamp Meta ke apne `status.timestamp` se aata hai (WhatsApp/Meta server delivery time), hamare local code ka delay nahi hai. Naye Diagnostics panel mein ab dono alag-alag dikhenge (`Meta Delivery` vs `Edge→Local`).
  4. **Dashboard real-time:** Ab `3s/5s/10s` polling ki jagah **SSE live stream** (`/api/events` aur `/staging/events`) laga hai — naya order, button tap, aur delivery status bina page reload kiye turant update hote hain (`124ms` / `49ms`), aur reply bhejte hi instant `"Sending…"` (`22ms`) dikhta hai.
