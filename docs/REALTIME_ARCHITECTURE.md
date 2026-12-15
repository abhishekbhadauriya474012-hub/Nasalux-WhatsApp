# Nasalux WhatsApp Real-Time Architecture

## 1. Executive Design Summary

Nasalux WhatsApp replaces multi-second fixed dashboard polling (`3s`/`5s`/`10s`) and fixed `15s` queue polling with an **event-driven local control plane** built on **Server-Sent Events (`GET /api/events`)**, **decoupled immediate outbound flushing (`wakeFlush()`)**, and **adaptive Cloudflare Queue polling (`2s` active / `5s` warm / `30s`–`60s` idle + exponential error backoff)**.

This keeps the existing external deployment footprint untouched (Cloudflare Worker `deploy/whatsapp-edge/worker.mjs` + encrypted Cloudflare Queue `nasalux-wa-3937` + loopback Express app on `127.0.0.1:3110`) while delivering sub-second UI updates and eliminating the 15-second confirmation receipt stall.

---

## 2. Transport Choice: SSE vs WebSockets

**Decision:** **Server-Sent Events (`EventSource` on `GET /api/events`)** over HTTP/1.1 keep-alive, rather than adding a WebSocket server (`ws`).

| Criterion | SSE (`GET /api/events`) | WebSockets (`ws`) |
| --- | --- | --- |
| **Directionality fit** | Server → browser push + standard HTTP `POST` mutations | Bidirectional socket (unnecessary for REST mutations) |
| **Auth compatibility** | Reuses `HttpOnly; SameSite=Lax` session cookie (`src/app.ts`) and `/staging` Basic + localhost guard (`src/staging.ts`) natively | Requires upgrade-handshake auth & CSRF origin checks |
| **Dependencies** | **Zero** new npm packages (`express` response stream) | Requires `ws` / socket framing dependencies |
| **Reconnection & replay** | Built-in browser `EventSource` auto-reconnect + `Last-Event-ID` / `?sinceId=` + 250-event ring buffer + `resync` | Must be hand-rolled |
| **Proxy / loopback behavior** | Standard HTTP stream with `X-Accel-Buffering: no` and `15s` `: heartbeat` | Extra proxy upgrade configuration |

---

## 3. End-to-End Event Flow

```
Customer WhatsApp
   │ (button tap / text / status)
   ▼
Meta Cloud API ──POST──▶ Cloudflare Edge Worker (deploy/whatsapp-edge/worker.mjs)
                              │ Verify HMAC + HKDF/AES-256-GCM seal
                              ▼
                         Cloudflare Queue (nasalux-wa-3937)
                              │ Adaptive HTTP pull (2s active / 5s warm / 30s-60s idle)
                              ▼
Local Worker (src/integrations/cloudflareQueue.ts + src/stagingServer.ts)
   │ 1. Open AES-GCM event + pass x-nasalux-edge-ts (row.timestamp_ms)
   │ 2. processMetaWhatsAppWebhook() -> handleWhatsAppButtonTap() / StatusUpdate()
   │ 3. Commits SQLite tx + inserts QUEUED outbound receipt (order_confirmed_v1)
   │ 4. Emits SSE events via RealtimeHub (order.updated, message.created, message.status)
   │ 5. Immediately calls flush() (NEVER blocked by message_backlog_count > 0!)
   ▼
Meta Graph API POST /messages ──▶ Updates message SENT + emits message.status SSE
   │
   ▼
Browser Dashboard (public/app.js EventSource('/api/events'))
   └─▶ Patches order cards, message bubbles, inbox & diagnostics in-place (<50ms)
```

---

## 4. RealtimeHub & SSE Protocol (`src/realtime.ts`, `src/app.ts`, `src/staging.ts`)

- **Hub attachment:** `getRealtimeHub(db)` uses a `WeakMap<DatabaseSync, RealtimeHub>` so every service (`orderService.ts`, `ownerMessaging.ts`, `alertService.ts`, `whatsappAdapter.ts`, `staging.ts`, `cloudflareQueue.ts`) emits events without changing existing DB function signatures or breaking test isolation.
- **Auth & isolation:**
  - `GET /api/events` is mounted after the `/api` authentication middleware in `src/app.ts` (enforcing `HttpOnly; SameSite=Lax` session cookie auth when `DASHBOARD_AUTH_ENABLED=true`).
  - `GET /staging/events` is mounted on the staging owner listener (`src/staging.ts`) behind loopback-only + HTTP Basic Auth (`owner:<DASHBOARD_ADMIN_PASSWORD>`), replacing the old `setInterval(refresh, 3000)` `/staging/status` polling script with `EventSource('/staging/events')` (falling back to 15s polling only on disconnect).
- **Stream headers:** `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`.
- **Ring buffer & reconnect:**
  - `MAX_BUFFER_SIZE = 250` events in memory with monotonically increasing numeric `id`.
  - On connect, server immediately sends `event: connected` with `{ clientId, lastEventId, serverTimeUtc }`.
  - If client reconnects with `Last-Event-ID` header or `?sinceId=<n>`:
    - If `sinceId` is within the 250-event buffer, missed events are replayed in order.
    - If `sinceId` predates the oldest buffered event, server sends `event: resync` (`{ reason: 'buffer_overflow', lastEventId, serverTimeUtc }`), triggering a debounced client resync (`scheduleResync()`).
- **Heartbeat & shutdown:** `: heartbeat\n\n` every `15,000 ms` (`unref()`ed timer); `hub.closeAll()` runs on server shutdown (`src/server.ts`, `src/stagingServer.ts`).

### Event Catalog

| Event | Payload | Trigger |
| --- | --- | --- |
| `connected` | `{ clientId, lastEventId, serverTimeUtc }` | Initial SSE handshake |
| `resync` | `{ reason, lastEventId, serverTimeUtc }` | Reconnect gap older than 250-event buffer |
| `order.updated` | `{ order }` | `createOrder`, status transitions, confirmation, help/hold, cancel, support conversation |
| `message.created` | `{ orderId, message, clientRequestId? }` | Queued/inbound/outbound message created (including optimistic owner reply) |
| `message.status` | `{ orderId, message }` | `QUEUED` → `SENT` / `DELIVERED` / `READ` / `FAILED` |
| `inbox.updated` | `{ pendingCount }` | Unassigned WhatsApp reply queued or assigned |
| `alert.created` / `alert.resolved` | `{ alert, openCount }` | Owner alert created or resolved |
| `diagnostics.updated` | `{ queue, messages, latency }` | Queue pull/error, outbound flush, or owner reply trace recorded |

---

## 5. Decoupled Outbound Flush & Single-Flight Coalescing (`src/staging.ts`)

### Previous Bug (Cause of the 15-Second Confirmation Receipt Stall)
Previously, `tick()` executed:
```ts
if (drainInbox && !await drainInbox()) return;
await flush();
```
Whenever `drainInbox()` pulled the customer's confirmation tap on page 0 and then saw `rows.length === 0 && message_backlog_count > 0` on page 1 (Cloudflare eventual consistency lag or another in-flight status event), `drainInbox()` returned `false` and **aborted `tick()` before `flush()`**. The already-committed `order_confirmed_v1` receipt waited a full `15,000 ms` timer interval.

### Optimized Design (`src/staging.ts`)
1. **Decoupled `tick()`:**
   - `const inboxClean = drainInbox ? await drainInbox() : true;`
   - `await flush();` **always runs**, regardless of `inboxClean` or `message_backlog_count`.
   - Only `runSchedulerTick(db, config)` (automated reminders) is gated on `inboxClean` so reminders are never emitted before an offline confirmation tap is drained.
2. **Per-DB single-flight coalesced `flush()`:**
   - Tracked via `activeFlushes = new WeakMap<DatabaseSync, Promise<void>>()`.
   - Concurrent `requestFlush()` / `tick()` callers do not drop work (`if (busy) return;` no longer drops outbound flushes); instead, `rerunFlush = true` ensures a second pass runs immediately after the active Meta request finishes.
   - `hub.onFlushRequested(() => { ... })` in `src/stagingServer.ts` triggers immediate flushing whenever `createOrder`, `handleWhatsAppButtonTap`, or `hub.requestFlush()` queues an outbound message.

---

## 6. Adaptive Cloudflare Queue Poller (`src/stagingServer.ts`, `src/integrations/cloudflareQueue.ts`)

1. **Early partial-batch termination (`src/integrations/cloudflareQueue.ts`):**
   - After `ack`, if `rows.length < 25 && backlogCount === 0`, `drain()` returns `true` immediately instead of issuing a wasted second empty `/pull` HTTP request.
2. **Edge-to-local latency capture:**
   - `cloudflareInbox` forwards Cloudflare lease enqueue time (`row.timestamp_ms`) via synthetic internal header `x-nasalux-edge-ts` to `processMetaWhatsAppWebhook()` to measure true `edgeToLocalMs`.
3. **Adaptive polling schedule (`src/stagingServer.ts` `computeNextPoll()`):**
   - **Backoff (`backoff`):** On consecutive errors, exponential backoff `5s → 10s → 20s → 40s → 60s` (`Math.min(60_000, 5000 * 2^(errCount-1))`).
   - **Active (`2,000 ms`):** When an outbound `QUEUED` message exists, `backlogCount > 0`, or within `3 minutes` of any order/message/webhook activity (`lastActiveMs`).
   - **Warm (`5,000 ms`):** `3 to 15 minutes` after last activity.
   - **Idle (`30,000 ms` → `60,000 ms`):** `30s` from `15 to 60 minutes` idle, `60s` beyond `60 minutes` idle in Cloudflare Queue mode (`15s` in direct webhook mode).

---

## 7. Frontend Incremental DOM, Optimistic Reply & Diagnostics (`public/app.js`)

- **Connection lifecycle:** Connects `EventSource('/api/events?sinceId=...')` only after authentication succeeds; disconnects on logout/401/`pagehide`; reconnects on `pageshow`/`visibilitychange`.
- **Status indicator (`#realtimePill`):** Displays `Live`, `Reconnecting`, or `Polling`. Unconditional `5s`/`10s` polling loops are removed; a `15s` fallback poll activates **only** on SSE error and stops immediately on `source.onopen`.
- **Incremental DOM updates:**
  - `patchOrderCard` / `upsertOrderInList` updates order rows by `data-id` without collapsing open inline timelines.
  - `upsertWhatsAppMessage` / `patchMessageStatusNode` keys message bubbles by `data-message-id` and `data-client-request-id`, updating `QUEUED` → `SENT` → `DELIVERED` → `READ` badges in-place while preserving scroll position (when scrolled >24px above bottom) and unsent form drafts.
  - `handleOwnerReplySubmit` inserts an optimistic `Sending… (queued)` bubble immediately with `clientRequestId`, broadcasts via SSE on DB commit, reconciles in-place when `message.created` / `message.status` arrives, and restores draft text on error.
- **Diagnostics views:** `#perfDiagnosticsFoldout` (global SSE, queue health/interval/pulls, latency P50/P95, recent traces) and `#orderDiagnosticsFoldout` (per-order milestone durations in `#detailPane`).
