# Nasalux 3937 webhook

This update adds an optional Cloudflare queue to the existing Windows staging project. The Worker exposes only /webhooks/whatsapp. The local dashboard stays on loopback. No DNS or Shopify changes are needed. These scripts do not publish the Meta app or change the saved callback.

## First installation

1. Use the intended Cloudflare account. Confirm the Workers subdomain and check that the Worker and queues named below are new. From the project root in PowerShell run `npm.cmd test`, then `npx.cmd --yes wrangler@4 login`. Review the account and permissions in the browser.
2. Run `.\deploy\whatsapp-edge\setup.ps1 -FirstInstall` in a fresh PowerShell window. It creates nasalux-wa-3937, its review queue and HTTP pull consumer. It deploys the Worker and passes only META_APP_SECRET and META_WEBHOOK_VERIFY_TOKEN from private staging settings to Cloudflare Worker secrets. The initial Worker returns 503 until configured. Keep the printed workers.dev hostname. If any step fails, inspect existing resources before resuming. Do not delete outstanding events.
3. Create a Cloudflare API token restricted to this account with Queues Edit for HTTP pull. Use `.\deploy\whatsapp-edge\setup.ps1 -ConfigureReceiver` and enter the main queue ID, account ID and token locally when prompted. Keep data/staging/cloudflare.env and settings.env private. Do not paste credentials in chat. A Queues Edit token can modify other queues in the same account.
4. Restart only Start-Nasalux-3937.cmd. Keep the previous tunnel open during cutover. Confirm the console indicates queue mode. The app checks Meta sender credentials before starting. Polling runs every 15 seconds while this process runs. Only the configured staging recipient is processed. Shopify and dispatch stay disabled.

## Verification and rollback

Append /webhooks/whatsapp to the exact HTTPS hostname printed by Wrangler. Check that a GET without a verify token returns 403. Check the queue binding and review consumer configuration. Run `node deploy/whatsapp-edge/check.mjs nasalux-wa-3937.YOUR-SUBDOMAIN.workers.dev` from the root with your actual Worker hostname before switching the Meta callback. Confirm a new processed webhook in the 3937 database and no outbound order. In Meta Configuration use the Worker callback and the private verify token, select Verify and save, then test the messages field. Verify a second successful delivery locally. Keep the Meta app unpublished until separately authorized. No real customer message is required.

If the new endpoint fails, keep or restore the working callback in Meta. Before disabling queue mode, drain both queues and inspect failed events. Stop the 3937 process, move cloudflare.env to a private backup location and restart. The original quick tunnel URL can change on restart. Use the current callback printed by its launcher only for rollback.

## Operating limits

- Cloudflare Free retains messages for 24 hours. Keep the receiver online regularly and watch the main and review queues for backlog, retries and quota warnings. Events can expire. Never rotate the app secret with undrained messages. It protects both the signature and the encrypted queue payload.
- The receiver processes events locally before acknowledgement. Replays use the existing webhook event hash. A failed pull pauses that scheduled cycle. Review queued failures manually. The Worker refuses requests over 96,000 bytes to leave room for encryption and encoding within the 128 KB queue limit.
- Keep the Worker and account subdomain names unchanged to keep the URL stable. Worker delivery does not run reminders or send replies while Windows is offline.

[Cloudflare pull consumers](https://developers.cloudflare.com/queues/configuration/pull-consumers/) · [Retention and quotas](https://developers.cloudflare.com/queues/platform/pricing/) · [Worker URLs](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)
