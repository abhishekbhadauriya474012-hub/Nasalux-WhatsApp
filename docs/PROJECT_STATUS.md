# Project Status Summary

Last verified: **2026-12-15 IST**

## Status Legend

- **Production / Live Staging Verified**: Observed on live Meta WhatsApp + Cloudflare Edge/Queue infrastructure with real `#1301` order test.
- **Locally Verified (Simulated / Mocked)**: Verified end-to-end via automated `node:test` suites (`npm test`) and isolated headless Chrome runs against mocked external APIs and temporary SQLite databases.
- **Pending Activation**: Implemented and verified locally; awaiting explicit owner cutover/activation or server restart.

## Feature Matrix

| Capability | Status | Notes |
| --- | --- | --- |
| Permanent Cloudflare Edge Webhook & Encrypted Queue | Production / Live Staging Verified | Live `whatsapp-edge` worker + Cloudflare Queue `nasalux-wa-3937` |
| Approved WhatsApp Confirmation & Receipt Templates | Production / Live Staging Verified | Verified on real order `#1301` (`Confirm order` + automatic receipt + read receipts) |
| Need Help Flow & Manual Support Reply Window | Production / Live Staging Verified + Locally Verified | 24h inbound window + `Customer Support` queue + close/confirm/cancel controls |
| 2h & 4h Reminder Schedule + Cancellation on Confirm | Locally Verified | Enforced in `schedulerService.ts` and `phase2.test.js` / `whatsappStaging.test.js` |
| Realtime Dashboard SSE + Adaptive Polling (`2s`/`5s`/`30-60s`) | Locally Verified | Verified across `perfRegression.test.ts`, `adaptivePolling.test.ts`, multi-tab SSE replay |
| Shipeaso & Dispatch Removal | Locally Verified | Zero outbound dispatch/fulfillment mutation code; legacy dispatch endpoints return `404` |
| Shopify Read-Only GraphQL Sync & `ON_HOLD` / Prepaid Guard | Production / Live Staging Verified + Locally Verified | `ShopifySync` + `shopifyRead.test.ts` |
| Separated Visibility (`#1304` + All New COD Orders, 6 Queues, 9 States, Always-Accessible Chat Panel) | Locally Verified / Pending Local Server Restart | Passes `npm test` (`79/79`) and headless Chrome desktop/mobile check; active `Start-Nasalux-3937.cmd` instance left running untouched |
| Cloudflare D1 Desk Portal (`Nasalux-Desk`) | Deployed / Locally Tested | `Nasalux-Desk` tests (`panel.test.mjs`, `ui.test.mjs`, `install.test.mjs`) available; Partner/Owner login hardening implemented |
| Production-Wide COD Automation (`cod_switch`) | **OFF (Pending Owner Approval)** | Intentionally disabled to prevent unapproved messaging to live customers |
| Hermes Multilingual Triage Assistant | **OFF in 3937 Staging (Optional)** | Rule fallback & minimum-context sandbox tested in `phase5.test.ts`; disabled during staging |

## Baseline Test Metrics

- Core suite (`npm test`): **79/79 passing** across 8 suites (`duration_ms 20572.7326` on prior verification run; re-verified after doc/gitignore updates before Git push).
