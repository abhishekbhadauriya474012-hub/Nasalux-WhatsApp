# Security Architecture & Privacy Controls

## Credential & Data Isolation

- **Git Exclusions (`.gitignore`)**: Blocks `.env`, `*.env`, `settings.env`, `cloudflare.env`, `*.dpapi`, keys/certificates, `data/`, `backups/`, `mailbox/`, SQLite databases (`*.db*`, `*.sqlite*`), `.wrangler/` state, ZIP archives, PDF handoffs, dashboard screenshots, and agent state directories. Only sanitized templates (`.env.example`) are committed.
- **Windows DPAPI Vault (`src/integrations/shopifyVault.ts`)**: Encrypts Shopify `clientId` and `clientSecret` at rest on Windows; secrets are never written to SQLite, `shopify-read.db`, or API responses.
- **Read-Only Shopify Boundary**: `ShopifyReader` enforces HTTPS `POST` to `shopify.com` GraphQL read scopes (`read_orders`) without write/fulfillment scopes.

## Webhook & Queue Cryptography

- **Cloudflare Edge (`deploy/whatsapp-edge/worker.mjs`)**:
  - Verifies Meta's `X-Hub-Signature-256` HMAC-SHA256 header against the raw request body using constant-time WebCrypto `HMAC.verify`.
  - Seals verified raw webhook bytes + MAC using HKDF-SHA256 derived AES-256-GCM keys before pushing to Cloudflare Queue `INCOMING` so queue storage alone cannot expose plaintext PII.
  - Enforces strict size ceiling (`96 KB`), `Cache-Control: no-store`, and `phone_number_id` filtering (`1543368302191108` or Meta sample `123456123`).
- **Local Queue Consumer (`src/integrations/cloudflareQueue.ts`, `src/integrations/whatsappAdapter.ts`)**:
  - Decrypts, re-verifies HMAC signature, and stores webhook events durably (`webhook_events`) with deduplication before acknowledging queue delivery (`ack`).
  - Failed decryptions/signatures retry and land in review/DLQ rather than silent acknowledgment.

## Dashboard & Manual Messaging Safeguards

- **Authentication (`src/auth.ts`)**: Mandatory in `live` mode via HTTP Basic Auth + signed `HttpOnly`, `SameSite=Lax` session cookies (`DASHBOARD_SESSION_SECRET`), separating the authenticated owner port (`3110`) from the public-facing webhook callback port (`3111`).
- **Desk Partner RBAC (`Nasalux-Desk/Nasalux-Desk/`)**: Independent Owner and Partner credentials (PBKDF2 passwords upgraded from single-use setup keys), 12-hour sessions, rate-limited login (`LOGIN_LIMIT`), and instant key rotation/disablement.
- **Outbound Guardrails**:
  - Live automation requires explicit switch activation (`cod_switch`), real clock mode, exact reminder delays (`120m` / `240m`), valid Indian phone number, non-opted-out recipient, `ON_HOLD` clear, and `whatsappOptIn === true`.
  - Opening any order chat panel is strictly read-only (`GET /api/orders/:id`).
  - Manual WhatsApp replies (`replyBlockReason`) block sending without valid phone, opt-in consent, or an active 24-hour customer inbound reply window.
  - Ambiguous network/provider outcomes (`staging_claims.outcome = 'sending'`) fail closed on restart and require human review before any resend.
