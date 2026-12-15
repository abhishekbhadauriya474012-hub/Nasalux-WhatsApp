# Adaptive Polling & Outbound Eligibility Bugfix Report

**Date:** 2026-12-14  
**Project:** `D:\AI-Projects\Nasalux-WhatsApp`  
**Pre-fix Source Backup:** `backups/source-pre-adaptive-fix-2026-12-14/` (`80` source/config/test/doc files; `0` `.env`, `settings.env`, or `.db` files)

---

## 1. Confirmed Root Cause

1. **Poller vs Flush Eligibility Mismatch (`src/stagingServer.ts` vs `src/staging.ts`):**
   - `computeNextPoll()` in `src/stagingServer.ts` checked:
     ```sql
     SELECT 1 FROM messages WHERE delivery_status='QUEUED' AND direction='OUTBOUND' LIMIT 1
     ```
   - Meanwhile, `flushOnce()` in `src/staging.ts` explicitly excluded `template_name = 'owner_manual_reply'` and any message already recorded in `staging_claims` (`NOT EXISTS (SELECT 1 FROM staging_claims WHERE message_id=messages.id)`), and inserted ineligible rows as `outcome='suppressed'` in `staging_claims` while keeping `messages.delivery_status='QUEUED'` for audit history.
   - As a result, any suppressed row (`outcome='suppressed'`), previously claimed `QUEUED` row (`sending`/`accepted`/`review`), or separately managed `owner_manual_reply` caused `hasQueued` to stay `true` indefinitely—locking the poller at **`2,000 ms` (`active`)** even with zero actionable work.
2. **Diagnostics Counter Inflation (`src/realtime.ts`):**
   - `getPerfDiagnostics()` counted all `QUEUED` outbound rows in `messages.pendingCount`, including suppressed, claimed, and `owner_manual_reply` rows, without distinguishing actionable work from suppressed audit rows.

---

## 2. Files Added & Modified

| File | Change |
| --- | --- |
| `src/outboundQueue.ts` *(New)* | Added shared `ACTIONABLE_OUTBOUND_FLUSH_WHERE` predicate, `selectFlushableOutboundMessages()`, `hasPendingOutboundFlush()`, `getOutboundQueueStats()`, `isStagingOutboundEligible()`, `computeNextPollState()`, and `createStagingPoller()` (injectable `now()` clock). |
| `src/staging.ts` | Switched `flushOnce()` to `selectFlushableOutboundMessages(db)` and `isStagingOutboundEligible()`; emitted `emitDiagnosticsUpdate(db)` when messages are suppressed so SSE diagnostics stay current. |
| `src/stagingServer.ts` | Replaced inline `computeNextPoll()` and timer closure with `createStagingPoller()` using the shared eligibility predicate. |
| `src/realtime.ts` | Switched `getPerfDiagnostics()` to `getOutboundQueueStats(db)`, returning `pendingCount` (actionable only), `suppressedCount`, `manualPendingCount`, `claimedQueuedCount`, and `failedCount`. |
| `tests/adaptivePolling.test.ts` *(New)* | Added 3 comprehensive regression tests covering all 12 mandatory scenarios (initially reproduced the bug `1 !== 0`, then verified passing). |
| `package.json` | Added `dist/tests/adaptivePolling.test.js` to `npm test`. |

---

## 3. Before-and-After Behavior

| Scenario | Before Fix | After Fix |
| --- | --- | --- |
| **Only `suppressed` messages exist (`QUEUED` + `staging_claims.outcome='suppressed'`)** | `hasQueued = true` forever; poller locked at **`2s` (`active`)**; `pendingCount = 1` | `hasPendingOutboundFlush = false`; poller transitions **`2s → 5s (warm) → 30s/60s (idle)`**; `pendingCount = 0`, `suppressedCount = 1`; audit row preserved |
| **Only claimed `QUEUED` messages exist (`sending`/`accepted`/`review`)** | Poller locked at **`2s` (`active`)**; `pendingCount` inflated | `hasPendingOutboundFlush = false`; poller transitions to **`idle`**; `pendingCount = 0`, `claimedQueuedCount = N` |
| **Only `owner_manual_reply` `QUEUED` exists** | Poller locked at **`2s` (`active`)**; `pendingCount` inflated | `hasPendingOutboundFlush = false`; poller transitions to **`idle`** once activity window passes; `pendingCount = 0`, `manualPendingCount = N` (marked `FAILED` on startup via `recoverOwnerReplies()`) |
| **Legitimate `QUEUED` outbound message or mixed suppressed + actionable** | `active (2s)` | Stays **`active (2s)`** (`pendingCount = 1`) until `flush()` sends the legitimate message, then drops to `pendingCount = 0` and backs off to `warm`/`idle` while suppressed history remains intact |
| **Cloudflare `backlogCount > 0` or queue errors** | `active (2s)` / exponential backoff | Preserved: `backlogCount > 0` keeps **`2s` (`active`)**; errors apply `5s → 10s → 20s → 40s → 60s` backoff and return to `idle` or `active` based on actual state |

---

## 4. Regression & Full Test Results

- **Pre-fix TDD reproduction (`node --test tests/adaptivePolling.test.ts`):** Failed as expected (`AssertionError: Suppressed message must not inflate actionable pendingCount: 1 !== 0`).
- **Post-fix `npm test` (`npm run build` + all 10 test files):** **38 / 38 tests passed** (`0` failed, `0` skipped, `13,398.22 ms`), including all `3` new tests in `tests/adaptivePolling.test.ts` (using fake `setTimeout` timers and injected clock).
  - Verified all 12 mandatory cases: suppressed-only, claimed-only, manual-only, legitimate queued, mixed suppressed + actionable, active → warm → idle transitions, activity restoration, Cloudflare backlog fast polling, exponential error backoff & recovery, restart without resending suppressed messages, duplicate confirmation idempotency, and authenticated `GET /api/diagnostics/perf` counters.

---

## 5. Expected Impact on Cloudflare Queue Consumption

- **Prevented Free-Tier Exhaustion:** A single suppressed or orphaned manual `QUEUED` row previously locked the poller at `2s` (`43,200` empty `/pull` ops/day — **4.32× over Cloudflare's `10,000` ops/day free tier**, costing ~$5/mo paid + overage).
- **Post-Fix Idle Consumption:** With the shared eligibility check, suppressed/claimed/manual rows no longer block idle backoff (`30s` from `15–60m`, `60s` beyond `60m`), restoring idle consumption to **`1,440` ops/day (`14.4%` of the `10,000/day` free tier)** while keeping **`2s` active polling** during live conversations.

---

## 6. Remaining Risks & Rollback

- **Remaining Risks:**
  - `src/orderService.ts` `conversationControls()` intentionally checks `NOT EXISTS (SELECT 1 FROM staging_claims WHERE message_id=messages.id AND outcome='suppressed')` so an in-flight `sending` message still disables duplicate manual buttons (`sending: true`); if a message were ever left stuck in `QUEUED` + `review` without calling `fail()`, `conversationControls` would show `sending: true` until marked `FAILED` (normal paths always call `fail()` / `handleWhatsAppStatusUpdate()`).
  - Live `Start-Nasalux-3937.cmd` runtime restart was not executed here per safety constraints (**Pending live verification** on next controlled restart).
- **Rollback Instructions:**
  1. Stop any running Nasalux server cleanly.
  2. Restore `src/` and `package.json` from `backups/source-pre-adaptive-fix-2026-12-14/` (without modifying `data/`, `settings.env`, or `cloudflare.env`).
  3. Run `npm run build && npm test`.

---

## 7. Hinglish Summary

- **Bug kya tha:** Jab koi message `staging_claims` mein `'suppressed'` (ya pehle se claimed / `owner_manual_reply`) hota tha, tab `messages` table mein uska `delivery_status` audit history ke liye `'QUEUED'` hi rehta tha. `src/stagingServer.ts` ka `computeNextPoll()` sirf `delivery_status='QUEUED'` dekh raha tha, isliye woh samajhta tha ki kaam pending hai aur poller hamesha **`2s` (`active`)** par atka rehta tha — jisse idle time mein bhi Cloudflare Queue free quota (`10k ops/day`) kharch ho sakta tha.
- **Fix kya kiya:** `src/outboundQueue.ts` mein ek shared eligibility rule banaya gaya hai jisko ab `staging.ts` (`flushOnce`), `stagingServer.ts` (`createStagingPoller`), aur `realtime.ts` (`getPerfDiagnostics`) teeno use karte hain. Suppressed, already-claimed, aur `owner_manual_reply` messages ab poller ko active nahi rakhte aur diagnostics mein `pendingCount` (actionable) vs `suppressedCount` / `manualPendingCount` / `claimedQueuedCount` alag-alag dikhte hain.
- **Result:** Pehle bug ko failing test se reproduce kiya, phir fix lagakar **`npm test` mein sabhi `38/38` tests pass** kiye (fake timers + isolated SQLite DBs ke saath).
