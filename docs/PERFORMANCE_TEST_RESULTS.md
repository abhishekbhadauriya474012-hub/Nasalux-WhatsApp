# Nasalux WhatsApp Performance Test & Benchmark Results

**Date:** 2026-12-14  
**Isolation Guarantee:** All automated tests and benchmarks ran exclusively against temporary SQLite databases in `os.tmpdir()`, ephemeral `127.0.0.1` ports, and mocked Meta / Cloudflare HTTP transports. Zero live Meta messages, zero Cloudflare Queue API calls, and zero `data/` or credential files were touched.

---

## 1. Automated Test Suite (`npm test`) — Verified

**Command:**
```powershell
npm test
```
*(Executes `npm run build` followed by `node --test dist/tests/phase1.test.js dist/tests/phase2.test.js dist/tests/phase3.test.js dist/tests/phase4.test.js dist/tests/phase5.test.js dist/tests/phase6.test.js dist/tests/whatsappStaging.test.js dist/tests/perfRegression.test.js tests/cloudflareQueue.test.mjs`)*

- **Result:** **35 / 35 tests passed** across **7 suites** (`0` failed, `0` skipped, `13,895.16 ms` reported in `#81`).
- **New Regression Suite (`tests/perfRegression.test.ts` — 3 comprehensive tests):**
  - Multi-tab SSE (`order.updated`, `message.created`, `message.status`, `inbox.updated`), `Last-Event-ID` / `?sinceId=` replay, `resync` buffer overflow, `hub.closeAll()`, and `401` auth guards on `/api/events` & `/api/diagnostics/perf` + `/staging` & `/staging/events` guards.
  - Decoupled `flush()` sending `order_confirmed_v1` receipt in the same tick (`< 2,000 ms`) even when Cloudflare reports `message_backlog_count > 0`, zero wasted extra `/pull` on partial/empty batches (`pullCalls === 1`), coalesced concurrent `flush()`, duplicate webhook idempotency, chronological `timestamp_ms` ordering, and transient `503` backoff/recovery.
  - Reminder cancellation on confirmation, removed dispatch endpoints returning `404` *(updated from the pre-refactor dispatch gate `409` assertion after dispatch/Shipeaso removal; observed benchmark timings below are unchanged)*, failed Meta `4xx` / ambiguous `missing_id` / `ECONNRESET` no-auto-replay, and restart recovery of interrupted `sending` claims.

---

## 2. Multi-Tab Headless Chrome CDP Browser Verification — Simulated / Verified

Executed against an isolated local dashboard (`/` & `/staging`, auth enabled, temporary SQLite DB, mocked Meta transport):

| Scenario | Observed Result | Threshold | Status |
| --- | --- | --- | --- |
| Dual-tab SSE connection (`/` in 2 tabs) | Both `#realtimePill` badges show `Live` (`connectedClients === 2`) | Connected | **Verified** |
| Signed inbound customer reply → both tabs update | `RT-UI-101` appeared in **both tabs in `124 ms`** without reload | `< 500 ms` | **Simulated** |
| Delivery webhook (`DELIVERED`) → open detail view | `#detailDeliveryRead` updated in **both tabs in `49 ms`** | `< 500 ms` | **Simulated** |
| Optimistic manual owner reply + draft preservation | `.wa-msg.optimistic` rendered in **`22 ms`**, reconciled to `SENT` with 0 duplicates; `#resolveActionNoteInput` draft `"unsent-draft-preserved"` intact | `< 200 ms` | **Simulated** |
| Diagnostics foldouts (`#perfDiagnosticsFoldout`, `#orderDiagnosticsFoldout`) | Rendered cleanly with zero secrets (`adminPassword`, `accessToken`, `appSecret`) and zero customer phone PII | Zero leaks | **Verified** |
| SSE disconnect & reconnect recovery (`hub.closeAll()`) | `#realtimePill` transitioned `Live → Reconnecting → Live` automatically | Auto-recover | **Verified** |
| `/staging` SSE stream (`/staging/events`) | Renders `EventSource('/staging/events')` (no unconditional `3s` polling) | Event-driven | **Verified** |

---

## 3. Isolated Latency & Scaling Benchmark (`scripts/benchmark-latency.mjs`) — Simulated

**Command:**
```powershell
node scripts/benchmark-latency.mjs --json
```
*(Run on Node `v26.13.0`, Windows x64, `25` iterations per post-optimization suite; mocked Cloudflare Queue RTT `15 ms`, mocked Meta Graph API RTT `40 ms` for template sends and `200 ms` for manual owner replies).*

### 3.1 Before vs After Latency Table

| Benchmark Scenario | Baseline (`pre-opt` build) | Optimized (`final` build) | Delta / Outcome |
| --- | --- | --- | --- |
| **Confirm tap w/ CF `backlog = 1` → receipt `SENT`** | **`0/5` flushed in same tick** (stalled until next `15,000 ms` poll!) | **`25/25` (100%) flushed in same tick** — Total w/ network: P50 **`106.84 ms`**, P95 **`121.01 ms`**, Avg **`109.34 ms`** | **15s stall eliminated** |
| **Pure local overhead (confirm → receipt `flush()`)** | N/A (skipped tick) | P50 **`36.84 ms`**, P95 **`51.01 ms`**, Avg **`39.34 ms`** | `< 55 ms` P95 local |
| **CF `/pull` calls per confirmation tick** | `2.00` pulls/tick (wasted empty page-1 pull) | **`1.00` pull/tick** (`50` total pulls for `25` creates + `25` confirms) | **`-50%` active pulls** |
| **Order create → Meta `SENT` (`15ms` CF + `40ms` Meta)** | P50 `145.97 ms`, P95 `167.01 ms`, Avg `149.24 ms` | P50 **`79.14 ms`**, P95 **`89.24 ms`**, Avg **`82.55 ms`** | **`-44.7%` avg latency** |
| **Order create → SSE `order.updated` push (`25` iters)** | `404` (`GET /api/events` absent) | P50 **`11.80 ms`**, P95 **`24.57 ms`**, Avg **`13.75 ms`** (`Last-Event-ID` replay `true`) | **`< 25 ms` P95 push** |
| **Owner reply (`200ms` Meta RTT) → Optimistic SSE** | Blocked `381.35 ms` avg (`350ms` Meta RTT) | SSE `message.created` (`QUEUED`) P50 **`5.75 ms`**, P95 **`12.32 ms`**, Avg **`7.02 ms`** (HTTP completes P50 `231.68 ms`) | **Instant UI feedback** |
| **`listOrders()` at `210` orders (`25` iters)** | P50 `47.92 ms`, P95 `55.14 ms`, Avg `49.29 ms` | P50 **`38.68 ms`**, P95 **`46.47 ms`**, Avg **`39.96 ms`** | **`-18.9%` avg** |
| **`getOrderDetail()` at `210` orders (`25` iters)** | P50 `0.94 ms`, P95 `1.26 ms` | P50 **`1.18 ms`**, P95 **`1.71 ms`**, Avg **`1.24 ms`** | Sub-2ms |
| **`GET /api/diagnostics/perf` (`100` traces)** | `404` (absent) | `200 OK` in **`12.77 ms`** (`avgLocalProcessingMs: 29.77`, `avgEdgeToLocalMs: 23.88`) | **Verified** |

### 3.2 External WhatsApp Delivery Separation

- **Observed on 2026-12-14 (`17:48:14 → 17:49:07` = `53s` and `17:49:38 → 17:50:30` = `52s`):**
  - `messages.delivered_at` records Meta's `status.timestamp` (`parseMetaTimestamp()`), NOT local poll arrival time.
  - Because external Meta Cloud API delivery and handset receipt emission (`sent_at → st.timestamp`) happen on Meta/WhatsApp servers, **that ~52s external interval is outside local code control** and remains **Pending live verification** in a controlled live run using the new separated metrics (`metaAcceptToDeliveredMs` vs `customerTapToLocalProcessMs` / `edgeToLocalMs`).

---

## 4. Cloudflare Queue Daily Operations Summary (Model)

| Orders / Day | Baseline `15s` Ops/Day | Adaptive `2s/5s/60s` Ops/Day | Free Tier Usage (`10k/d`) | Monthly Cost |
| ---: | ---: | ---: | ---: | ---: |
| **0 (Idle)** | 5,760 | **1,440** (`-75%`) | **14.4%** | **$0.00** |
| **10** | 6,040 | **2,850** (`-53%`) | **28.5%** | **$0.00** |
| **50** | 7,160 | **6,960** | **69.6%** | **$0.00** |
| **200** | 11,360 (Over Free) | **18,060** (Paid base) | 180.6% | **$5.00/mo** (`541.8k` ops < 1M included) |
