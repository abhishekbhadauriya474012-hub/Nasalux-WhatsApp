# Project Handover — Nasalux WhatsApp Automation

## System Purpose

Automate COD order confirmations and structured customer support triage via WhatsApp Business Cloud API for `nasalux.store`, while giving the owner (and authorized Desk partner) a responsive, mobile-friendly dashboard without mutating Shopify orders or triggering automated dispatch/shipping actions.

## Active Components & Entry Points

| Component | Entry Point | Role |
| --- | --- | --- |
| Local Live / 3937 Server | `Start-Nasalux-3937.cmd` -> `src/stagingServer.ts` | Owner dashboard (`127.0.0.1:3110`), SSE stream, ShopifySync, adaptive Cloudflare queue consumer, reminder scheduler |
| Local Demo Server | `start-demo.cmd` / `src/server.ts` | Offline sandbox (`127.0.0.1:3000`) with virtual demo clock and webhook/button simulator |
| Cloudflare Webhook Edge | `deploy/whatsapp-edge/worker.mjs` | Permanent Meta callback endpoint; HMAC-SHA256 verification + AES-256-GCM sealing into Cloudflare Queue |
| Cloudflare Cloud Engine | `deploy/cloud/worker.mjs` / `live.mjs` | Edge automation/shadow worker with D1 persistence (`schema.sql`, `desk.sql`) |
| Nasalux Desk | `Nasalux-Desk/Nasalux-Desk/worker.mjs` | Remote Workers + D1 Owner/Partner portal (`setup.mjs` CLI management) |

## Verified vs. Pending Boundaries

- **Production/Staging Verified**:
  - Permanent Cloudflare webhook Worker + encrypted Cloudflare Queue ingestion (`whatsapp-edge`)
  - Meta WhatsApp Cloud API approved template delivery (`nasalux_cod_order_confirm`, `nasalux_cod_order_confirmed`), confirmation receipt, interactive button routing (`#1301` real order test)
  - Read-only Shopify GraphQL sync (`ShopifyReader` + `ShopifySync`) into `shopify-read.db`
- **Locally Tested & Verified (Mocked Transports / Isolated DB)**:
  - Separated Shopify visibility (`#1304` + subsequent COD orders, 6 dashboard queues, all 9 visibility statuses, non-retroactive Automation OFF -> ON, hold release, consent fix, zero-send accessible WhatsApp chat panel)
  - SSE real-time updates, adaptive polling (`2s` / `5s` / `30s–60s`), crash recovery, backup/restore, owner/partner auth
- **Pending / Disabled**:
  - Wide production COD automation toggle remains **OFF** (`cod_switch.enabled_since = 0`) until explicit owner activation
  - Running live local server on port `3110` must be restarted on owner schedule to pick up the newest compiled visibility changes in `dist/`

## Operational Rules

1. Never enable `cod_switch` without verifying Shopify read sync freshness and Meta template approvals.
2. Keep `data/`, `backups/`, `mailbox/`, and `*.dpapi` offline and out of version control.
3. Never delete local SQLite DB files without running `npm run backup` first.
4. No Shipeaso or external courier dispatch automation exists in this codebase (`404` on legacy dispatch routes).
