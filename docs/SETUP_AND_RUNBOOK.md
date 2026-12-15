# Nasalux WhatsApp — Setup & Operations Runbook

## 1. Clean Install & Verification

1. Ensure Node.js `v26+` is installed (`node -v`).
2. Copy `.env.example` to `.env` (for live mode) or run `start-demo.cmd` / `./start-demo.ps1` directly for local demo mode.
3. Run the automated verification suite:
   ```cmd
   npm ci
   npm run build
   npm test
   ```
   All automated test suites (`tests/phase1.test.ts`..`tests/phase6.test.ts`, `shopifyRead.test.ts`, `whatsappStaging.test.ts`, `perfRegression.test.ts`, `adaptivePolling.test.ts`, `cloudflareQueue.test.mjs`) must pass with `0` failures.

## 2. Demo vs. Live Mode Isolation

| Setting | Demo (`NASALUX_MODE=demo`) | Live (`NASALUX_MODE=live`) |
| --- | --- | --- |
| SQLite Database | `data/demo/nasalux-demo.db` | `data/live/nasalux-live.db` |
| Local Mailbox Dir | `data/demo/mailbox/` | `data/live/mailbox/` (when `MAILBOX_MODE=local`) |
| Dashboard Auth | Optional (`false` by default) | **Required** (`DASHBOARD_ADMIN_PASSWORD` + `DASHBOARD_SESSION_SECRET` mandatory; server refuses to start if missing) |
| Shopify Integration | Simulated / read-only webhook testing | Read-only order sync (`read_orders`), zero fulfillment or shipping mutations |

## 3. Always-On Deployment & HTTPS

### HTTPS Reverse Proxy (`TRUST_PROXY=true`)
Webhooks from Shopify and Meta WhatsApp Cloud API require HTTPS in production, and secure session cookies require HTTPS when `TRUST_PROXY=true` or `PUBLIC_BASE_URL=https://...`.
1. Use `deploy/Caddyfile.example` as a starting point for Caddy (`reverse_proxy 127.0.0.1:3000`).
2. In `.env`, set:
   ```env
   NASALUX_MODE=live
   HOST=127.0.0.1
   PORT=3000
   PUBLIC_BASE_URL=https://orders.nasalux.store
   TRUST_PROXY=true
   DASHBOARD_AUTH_ENABLED=true
   DASHBOARD_ADMIN_PASSWORD=<strong-unique-password>
   DASHBOARD_SESSION_SECRET=<64-char-random-hex-secret>
   ```

### Windows Always-On Service (Scheduled Task)
Run PowerShell as Administrator from the repository root:
```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\install-windows-task.ps1 -Mode live
Start-ScheduledTask -TaskName 'NasaluxWhatsAppService'
```

### Linux Always-On Service (`systemd`)
1. Copy the repository to `/opt/nasalux-whatsapp` and create `/opt/nasalux-whatsapp/.env`.
2. Install `deploy/nasalux.service` to `/etc/systemd/system/nasalux.service`.
3. Enable and start:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now nasalux
   ```

## 4. External Integration Connection Checklist

1. **Shopify (`SHOPIFY_*` — Read-Only):**
   - `SHOPIFY_SHOP_DOMAIN` (e.g. `nasalux.myshopify.com`)
   - `SHOPIFY_ACCESS_TOKEN` (read-only Admin API token with `read_orders`, if used)
   - `SHOPIFY_WEBHOOK_SECRET` (used to verify `X-Shopify-Hmac-Sha256` on `POST /webhooks/shopify`)
   - Register read-only webhooks (`orders/create`, `orders/updated`, `orders/cancelled`) pointing to `https://<domain>/webhooks/shopify`.
   - Nasalux operates strictly read-only against Shopify (no fulfillment holds, releases, or shipping mutations). See [docs/SHOPIFY_READ_ONLY.md](SHOPIFY_READ_ONLY.md) for customer messaging controls.

2. **Meta WhatsApp Cloud API (`META_*`):**
   - `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`
   - Approved utility template (`META_TEMPLATE_NAME`, default `nasalux_order_confirmation`) with quick-reply buttons.
   - Configure Meta webhook callback URL to `https://<domain>/webhooks/whatsapp` (verifies `GET /webhooks/whatsapp` challenge and `X-Hub-Signature-256` on `POST`).

3. **Owner Email Alerts (`MAILBOX_MODE=smtp`):**
   - Set `MAILBOX_MODE=smtp`, `OWNER_ALERT_EMAIL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`.
   - Keep `MAILBOX_MODE=local` for local verification without external SMTP.

4. **Hermes Assistant (Optional, Owner Review Only):**
   - `HERMES_ENABLED=true|false` (runtime-toggleable in UI or `POST /api/settings/hermes`).
   - `HERMES_MODE=auto|cli|http`, `HERMES_ENDPOINT` (optional HTTP endpoint), `HERMES_TIMEOUT_MS=5000`.
   - Safety invariant: Hermes never auto-confirms, auto-cancels, or auto-sends customer messages.

## 5. SQLite Backup & Restore Procedure

### Creating a Live Backup
- **CLI:**
  ```cmd
  npm run backup
  ```
  Or specify an explicit output path:
  ```cmd
  npm run backup -- --out backups/manual-snapshot.db
  ```
- **Dashboard UI / API:** Click **Backup DB** in the Demo Simulator / Ops drawer (calls `POST /api/admin/backup` when authenticated).

### Restoring from Backup
1. Stop the running Nasalux server process first so no writer holds the target SQLite file.
2. Run restore with `--force` (automatically verifies `PRAGMA integrity_check` on the backup, saves a `.pre-restore.<timestamp>.bak` copy of the existing DB, cleans stale `-wal`/`-shm` files, and verifies `PRAGMA integrity_check` after restore):
   ```cmd
   npm run restore -- --file backups/live-2026-12-11T12-00-00-000Z.db --force
   ```
3. Restart the server (`start-live.cmd` or `systemctl start nasalux`).

## 6. Security Rules

- **Never commit `.env` or real secrets** (tokens, webhook secrets, SMTP passwords, session secrets).
- **Never expose secrets** via `/api/integrations/status` or logs.
- **Keep live dashboard auth enabled** (`DASHBOARD_AUTH_ENABLED=true` is enforced in `live` mode).
- **Keep demo and live data separate** (`data/demo/` vs `data/live/`).
