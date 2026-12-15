# Nasalux WhatsApp Automation & Customer Support

Real-time WhatsApp COD order confirmation, reminder automation, Shopify order visibility sync, and owner/partner support console for **nasalux.store**.

## Features

- **Real-Time Owner Dashboard (`http://127.0.0.1:3110` live / `3000` demo)** with Server-Sent Events (SSE), missed-event `Last-Event-ID` replay, fallback polling, and diagnostics.
- **Separated Order Visibility & Messaging Eligibility**: Imports real Shopify COD orders (starting from `#1304` and subsequent orders) into the dashboard regardless of consent, phone validity, hold state, or Automation ON/OFF status without triggering unapproved WhatsApp sends.
- **Six Actionable Queues**: `Needs Action`, `Awaiting Confirmation`, `Confirmed`, `On Hold`, `Customer Support`, and `All Orders`.
- **Accessible WhatsApp Conversation Panel**: Every visible order opens its WhatsApp chat panel (populated with customer name, phone, order details, payment method, full history or empty reason, delivery/read receipts, real-time incoming messages, and explicit disabled-reply explanations).
- **Shopify Read-Only Synchronization**: Incremental cursor-based Shopify GraphQL sync into an isolated SQLite mirror (`shopify-read.db`) with `ON_HOLD` auto-re-evaluation, cancellation handling, and prepaid conversion protection.
- **Edge Webhook Security & Offline Buffering**: Permanent Cloudflare Worker webhook receiver (`deploy/whatsapp-edge`) verifies Meta `X-Hub-Signature-256`, encrypts payloads with AES-256-GCM + HKDF before writing to Cloudflare Queues, and supports HTTP Pull adaptive polling (`2s` active -> `5s` warm -> `30s–60s` idle) with immediate outbound flushing.
- **Automated Reminders & Owner Controls**: Approved WhatsApp templates with interactive `Confirm order` and `Need help` buttons, +2h and +4h reminders (configurable), automatic confirmation receipt, manual reply 24h window guard, opt-out handling, and **no application-level dispatch/shipping mutations**.

## Architecture

```mermaid
flowchart LR
    SH["Shopify Store (Read-Only GraphQL)"] -->|"10s Poll"| SY["ShopifySync (shopify-read.db)"]
    SY --> CA["codAutomation Visibility & Gate"]
    META["Meta WhatsApp Cloud API"] -->|"HTTPS Webhook + HMAC"| EDGE["Cloudflare Edge Worker (whatsapp-edge)"]
    EDGE -->|"AES-256-GCM Payload"| CFQ["Cloudflare Queue (INCOMING)"]
    CFQ -->|"Adaptive HTTP Pull"| APP["Node.js + Express + TypeScript Server"]
    CA --> APP
    APP <--> DB["SQLite (orders.db WAL)"]
    APP -->|"SSE + REST API"| UI["Owner Dashboard (public/)"]
    APP -->|"Approved Templates & Manual Replies"| META
    CLOUD["Cloudflare Worker + D1 (deploy/cloud, Nasalux-Desk)"] <-->|"Cloud Shadow / Desk Option"| CFQ
```

## Technology Stack

- **Runtime & Language**: Node.js `>=26.0.0` (built-in `node:sqlite`, `node:test`), TypeScript `5.8.2`
- **Backend**: Express `^5.1.0`, SSE real-time hub, Nodemailer (local mailbox capture or SMTP)
- **Frontend**: Vanilla ES modules (`public/app.js`, `public/shopify.js`), responsive CSS & semantic HTML
- **Edge & Cloud**: Cloudflare Workers, Cloudflare Queues, Cloudflare D1 (`deploy/whatsapp-edge/`, `deploy/cloud/`, `Nasalux-Desk/Nasalux-Desk/`)
- **Security**: Windows DPAPI encrypted Shopify vault (`shopifyVault.ts`), HMAC-SHA256 Meta webhook verification, AES-256-GCM queue payload sealing, Basic + HMAC-signed `HttpOnly` session cookies

## Folder Structure

```text
Nasalux-WhatsApp/
├── src/                        # Core TypeScript backend, DB, scheduler, realtime & integrations
│   ├── integrations/           # Meta WhatsApp, Shopify read-only sync, Cloudflare Queue, Hermes
│   ├── scripts/                # SQLite online backup & restore utilities
│   ├── server.ts               # Demo / local Express server entry point
│   └── stagingServer.ts        # Live 3937 + staging server with adaptive queue consumer
├── public/                     # Owner dashboard web UI (HTML, CSS, JS, SSE client)
├── tests/                      # Automated test suites (node:test + simulated transports)
├── deploy/
│   ├── whatsapp-edge/          # Permanent Meta webhook Cloudflare Worker -> Queue producer
│   ├── cloud/                  # Cloud automation worker, D1 schema/desk SQL, migration scripts
│   ├── panel/                  # Cloudflare panel worker assets
│   └── *.example / *.ps1       # Reverse proxy (Caddy), systemd service, Windows Task Scheduler
├── Nasalux-Desk/Nasalux-Desk/  # Cloudflare Worker + D1 Desk UI with Owner/Partner auth
├── scripts/                    # Cloudflare & Shopify setup helpers, registration, benchmarking
├── docs/                       # Handover, deployment, security, status & optimization reports
├── .env.example                # Sanitized environment variable template
└── *.cmd / *.ps1               # Windows launchers (demo, live, staging, 3937, setup)
```

## Local Development

**Prerequisites:** Node.js `v26+`, npm. No paid accounts or API keys are required for demo mode.

```cmd
:: Windows CMD (installs dependencies if needed, compiles TypeScript, starts demo server)
start-demo.cmd
```

```powershell
# PowerShell
.\start-demo.ps1
```

Or run directly with npm:

```powershell
npm ci
npm run dev       # Node watch mode on src/server.ts (http://127.0.0.1:3000)
```

For staging / 3937 mode on Windows:

1. Generate/configure private settings locally under `data/staging/settings.env` and `data/staging/cloudflare.env` (never commit these files; see `.env.example` and `WHATSAPP-STAGING.md`).
2. Connect Shopify credentials into Windows DPAPI storage via `Connect-Shopify.cmd` (`scripts/connect-shopify.mjs`).
3. Start with `Start-Nasalux-3937.cmd` (builds `dist/` and runs `node dist\src\stagingServer.js --nasalux-3937` on port `3110`).

## Cloudflare Deployment

- **Webhook Producer (`deploy/whatsapp-edge/`)**: Handles Meta challenge (`GET /webhooks/whatsapp`), validates `x-hub-signature-256`, encrypts verified events using `META_APP_SECRET`, and enqueues into Cloudflare Queue `INCOMING` (`nasalux-wa-3937`). Deploy/configure only with `wrangler` and Cloudflare Worker secrets (`META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`).
- **Cloud Automation & D1 (`deploy/cloud/`)**: Schema definitions in `deploy/cloud/schema.sql` and `deploy/cloud/desk.sql`; migration/cutover helpers (`cutover.mjs`, `handoff.mjs`, `update-desk.mjs`).
- **Nasalux Desk (`Nasalux-Desk/Nasalux-Desk/`)**: Standalone Workers + D1 dashboard with Owner/Partner key-to-password authentication and rate-limited login.

See [docs/DEPLOYMENT_GUIDE.md](docs/DEPLOYMENT_GUIDE.md) before performing any remote Cloudflare action.

## Required Environment Variables

Use [.env.example](.env.example) as a baseline. Never place real secrets in `.env.example`, Git commits, or `wrangler.jsonc`.

| Variable | Purpose |
| --- | --- |
| `NASALUX_MODE` | `demo` or `live` |
| `HOST`, `PORT`, `PUBLIC_BASE_URL` | Server bind address & callback/alert base URL |
| `DASHBOARD_AUTH_ENABLED`, `DASHBOARD_ADMIN_PASSWORD`, `DASHBOARD_SESSION_SECRET` | Owner dashboard login & signed `HttpOnly` session cookies (required in `live` mode) |
| `REMINDER_1_DELAY_MINUTES`, `REMINDER_2_DELAY_MINUTES` | Reminder timings (`120` and `240` min in 3937 live mode) |
| `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN` | Meta WhatsApp Cloud API & webhook HMAC credentials |
| `META_TEMPLATE_NAME`, `META_CONFIRMED_TEMPLATE_NAME`, `META_TEMPLATE_LANGUAGE`, `META_API_VERSION` | Approved WhatsApp utility templates & Graph API version |
| `STAGING_PHONE` | Single allowlisted E.164 recipient when running in staging mode |
| `CF_ACCOUNT_ID`, `CF_QUEUE_ID`, `CF_QUEUE_TOKEN` | Cloudflare Queues HTTP Pull consumer settings (stored locally in `data/staging/cloudflare.env`) |
| `MAILBOX_MODE`, `SMTP_*`, `OWNER_ALERT_EMAIL` | Local JSON mailbox capture or SMTP owner alerts |

## Database Setup

- **Local SQLite (`src/db.ts`)**: Uses Node.js built-in `node:sqlite` in WAL mode with foreign keys enabled (`data/demo/nasalux-demo.db`, `data/staging/orders.db`, `data/staging/nasalux-3937/orders.db`, and `data/live/nasalux-live.db`). Schema initialization and non-destructive migrations run automatically on startup.
- **Shopify Mirror (`src/integrations/shopifySync.ts`)**: Maintains an isolated SQLite DB (`shopify-read.db`) with `shopify_summary`, `shopify_cursor`, `shopify_preview`, and `shopify_contact_check`.
- **Cloudflare D1**: `deploy/cloud/schema.sql` (`control`, `purchases`, `chats`, `optouts`, `staff`, `changes`, `receipts`) and `deploy/cloud/desk.sql` (`nx_automation`, `nx_history_progress`, `nx_history`, `nx_desk_orders`).

## Authentication & Partner Access

- **Local Owner Console (`src/auth.ts`)**: HTTP Basic Auth + `POST /api/auth/login` issuing HMAC-signed `HttpOnly`, `SameSite=Lax` cookies. Authentication is mandatory in `live` mode (`PORT=3110` dashboard; public `callback` listener only exposes `/webhooks/whatsapp`).
- **Nasalux Desk (`Nasalux-Desk/Nasalux-Desk/`)**: Dual Owner/Partner onboarding via one-time setup keys rotated into PBKDF2-derived passwords (12–128 chars), backed by D1 `staff` / session tokens and per-route `LOGIN_LIMIT` rate limiting. Partner access can be disabled or rotated anytime via `Nasalux-Desk/Nasalux-Desk/setup.mjs`.

## WhatsApp Automation Workflow & Live ON/OFF Behavior

1. **Visibility Sync (Always Active when Shopify is connected)**: Imports new real COD orders from `#1304` onward regardless of Automation ON/OFF, phone validity, consent, or `ON_HOLD` status—zero WhatsApp messages are sent during ingestion.
2. **Automation OFF (`cod_switch.enabled_since = 0`)**: Eligible COD orders remain visible under `Automation Off`; ineligible orders show `Needs Action` (consent/phone) or `On Hold` (`Shopify ON_HOLD`). No automated WhatsApp messages are queued.
3. **Automation ON**: Evaluates new post-enable eligible COD orders only (**no retrospective messaging** for `#1304` or pre-enable orders). Sends `order_confirmation_v1` once -> transitions through `Confirm order` (`CONFIRMED` + single receipt, reminders stopped) or `Need help` (`CUSTOMER_SUPPORT` + single plain help acknowledgement, manual reply enabled inside 24h window) -> or `+2h` and `+4h` reminders when silent.
4. **Safety Protections**: Cancellations and conversions to `PREPAID` immediately stop pending reminders/queued prompts. Manual dashboard replies verify consent, phone eligibility, opt-out status, and 24-hour verified customer inbound window (`replyBlockReason`).

## Testing Instructions

All automated tests run offline against isolated temporary SQLite databases and mocked Meta/Shopify/Cloudflare HTTP transports:

```powershell
npm run build
npm test
```

Cloud worker & Desk unit tests can also be run individually:

```powershell
node --test deploy/cloud/flow.test.mjs deploy/cloud/shadow.test.mjs deploy/cloud/handoff.test.mjs deploy/cloud/meta-probe.test.mjs deploy/cloud/update-desk.test.mjs
node --test Nasalux-Desk/Nasalux-Desk/tests/panel.test.mjs Nasalux-Desk/Nasalux-Desk/tests/ui.test.mjs Nasalux-Desk/Nasalux-Desk/tests/install.test.mjs
```

## Recovery & Maintenance

- **SQLite Backup**: `npm run backup` creates a verified online SQLite snapshot under `backups/`.
- **SQLite Restore**: Stop the server and run `npm run restore -- --file backups/<snapshot>.db --force`.
- **Ambiguous Sends**: Crashed or timed-out outbound Meta calls (`staging_claims.outcome='sending'`) are marked `FAILED` / manual review on restart—never auto-replayed—to prevent duplicate customer messages.
- **Additional Docs**: See [docs/PROJECT_HANDOVER.md](docs/PROJECT_HANDOVER.md), [docs/DEPLOYMENT_GUIDE.md](docs/DEPLOYMENT_GUIDE.md), [docs/SECURITY.md](docs/SECURITY.md), and [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md).
