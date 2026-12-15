# Deployment Guide — Nasalux WhatsApp Automation

> **Warning**: Keep live automation **OFF** during deployment until health checks, webhook verification, and Shopify sync freshness are confirmed.

## 1. Local Windows Host (`Start-Nasalux-3937.cmd`)

1. Install Node.js `v26+`.
2. Clone the private repository and install dependencies:
   ```powershell
   npm ci
   npm run build
   ```
3. Configure private local runtime files (not stored in Git):
   - Copy `.env.example` patterns into `data/staging/settings.env` (set `DASHBOARD_ADMIN_PASSWORD`, `DASHBOARD_SESSION_SECRET`, `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, template names, `STAGING_PHONE`).
   - Run `Connect-Cloudflare.cmd` once to configure `data/staging/cloudflare.env` (`CF_ACCOUNT_ID`, `CF_QUEUE_ID`, `CF_QUEUE_TOKEN`).
   - Run `Connect-Shopify.cmd` once to store encrypted Shopify OAuth client credentials using Windows DPAPI.
4. Run tests safely before launch:
   ```powershell
   npm test
   ```
5. Launch via `Start-Nasalux-3937.cmd` (checks `data\staging\nasalux-3937\cloud-owner.lock`, builds TypeScript, starts `dist\src\stagingServer.js --nasalux-3937` on `http://127.0.0.1:3110`).

## 2. Cloudflare Edge Webhook (`deploy/whatsapp-edge/`)

`deploy/whatsapp-edge/` deploys the permanent Meta webhook receiver bound to Queue producer `INCOMING` (`nasalux-wa-3937`):

1. Configure Wrangler secrets (never commit secrets in `wrangler.jsonc`):
   ```powershell
   cd deploy/whatsapp-edge
   npx wrangler secret put META_APP_SECRET
   npx wrangler secret put META_WEBHOOK_VERIFY_TOKEN
   npx wrangler deploy
   ```
2. Verify signature verification and queue health with `node deploy/whatsapp-edge/check.mjs` without altering live queues unexpectedly.

## 3. Cloudflare D1 & Desk Portal (`deploy/cloud/` & `Nasalux-Desk/Nasalux-Desk/`)

- D1 database schemas live in `deploy/cloud/schema.sql`, `deploy/cloud/desk.sql`, and `Nasalux-Desk/Nasalux-Desk/panel.sql`.
- Manage `Nasalux-Desk` partner access without touching secrets in Git:
  - `node setup.mjs --disable-partner`
  - `node setup.mjs --rotate-partner`
  - `node setup.mjs --rotate-owner`
  - `node setup.mjs --update`
- Note: Do not modify or redeploy active Cloudflare Workers while live traffic or staging verification is running without owner sign-off.

## 4. Always-On / Linux Reverse Proxy Option (`deploy/`)

- `deploy/Caddyfile.example`: TLS reverse proxy configuration forwarding HTTPS webhooks safely while setting `TRUST_PROXY=true`.
- `deploy/nasalux.service` & `deploy/install-windows-task.ps1`: Process supervision templates for always-on hosting.
