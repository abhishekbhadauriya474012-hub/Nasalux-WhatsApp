# Nasalux Shopify order sync

14 December 2026 · feb6kk-0j.myshopify.com · Admin GraphQL 2026-10 · read_orders

## Daily use

Run Start-Nasalux-3937.cmd once under the Windows account used for setup. Keep the terminal open. Open [Owner dashboard](http://127.0.0.1:3110/), sign in and expand **Shopify orders**. The staging sample button is for separate WhatsApp tests and can send a real message. No sample is needed for Shopify sync.

Select Today, Yesterday or Last 7 days (default). The list uses placement time in India, newest first, with 25 orders per page. The date label shows the exact range. Last 7 days follows the Nasalux Orders card observed on 14 December, from midnight seven days ago through today (7-14 December in that example). The total includes cancelled orders and excludes test orders. Cancelled overlaps the payment counts. COD uses the gateway label. Prepaid means paid with no COD gateway. Other payment covers remaining statuses. The table shows fulfillment independently. No category authorizes shipping.

A running 3937 process checks for changes about 10 seconds after each successful pass. While offline, the laptop cannot fetch changes. Startup resumes from the last completed scan with a two-minute overlap, bounded by the start of the displayed Last 7 days range. The first run after the date fix scans the full range again. Older orders with recent updates still sync, but stay outside the placement date count. It follows cursors and ignores duplicates and older versions. Failed syncs back off. The panel reads the local mirror every ten seconds when open and every thirty seconds when collapsed. Check the last sync time before relying on it.

## Phase 4 dry run

Open **Shopify orders** and find **WhatsApp COD · Dry run**. Use **Sample COD · fictional** to explore the four simulated replies. The separate Test order button belongs to WhatsApp staging and can send a real message.

The first complete sync after this upgrade saves an IST-visible cutoff in the Shopify mirror. Orders created at or before that instant remain historical, even after edits or restarts. A new empty mirror establishes a new cutoff. The panel counts all pages of the selected period, while the preview selector lists the current page and the fictional sample.

Each successful sync evaluates newer orders once per Shopify ID against their latest known state. Pending, unfulfilled, non-cancelled COD orders with positive INR amounts can show a preview. Test orders stay hidden. The simulated timeline starts at the first qualifying sync and shows reminders at +2h and +4h. Duplicate updates cannot restart the timeline. Cancellation, fulfillment or payment changes remove the active preview on the next successful sync.

The reply selector is a temporary browser simulation. It illustrates confirmation, a request for cancellation, a support request or no reply. It does not record customer decisions, verify phone numbers or permission, enqueue any messages, or modify Shopify or Shipeaso. The cancellation scenario is illustrative and does not add a Meta template button. Real automation would require a separately verified phone, opt-in source and fresh activation cutoff.

## Customer messaging on the 3937 server

The authenticated Shopify orders panel has a separate WhatsApp confirmations switch. It starts OFF. The dry run and test order shortcut stay independent. The preview sends nothing. The test shortcut can message the configured test number.

Turning on requires confirmation of real sends, Meta charges and two reminders. Each enable sets a new order creation cutoff. Edits never bring older orders into scope. The setting survives restarts. Only new pending, unfulfilled COD orders with positive INR value qualify. Test orders, #1301, opted-out phones and the sender and test numbers are excluded. A Shopify hold waits for release. Order, billing and shipping numbers must agree. The app checks whatsapp_sms_consent for exactly one Yes and reads Shopify again before each request or reminder.

No response schedules reminders at about 2 and 4 hours, subject to server uptime. Confirm stops reminders and queues one receipt. Need Help stops reminders and opens support. The owner can reply during a verified customer conversation. Turning off stops further automatic sends and clears scheduled reminders for enrolled orders. A request already submitted to Meta may still arrive. Old campaigns do not resume on the next activation. Inbound events and manual support remain available.

Shopify sync and local processing require the 3937 process. When the server returns, the mirror syncs the rolling order window before processing eligible orders. A stale cache, queue backlog or failed lookup delays prompts. Look at Needs your action for order changes and unknown delivery outcomes.

## Setup and recovery

- **Setup needed**. Run Connect-Shopify.cmd. Enter the Client ID and Client Secret separately at the hidden prompts. Use only the intended Nasalux app installed on this store. Press Enter at the choice prompt to verify an existing installation. To rotate the credentials type REPLACE. The helper checks the store, scope and order query before replacing the encrypted file.
- **Sync failed**. Check the displayed error code. NETWORK means check connectivity. LOGIN_HTTP_401 means verify the app credentials and installation. CHECK_SCOPE means verify read_orders. CHECK_DATA_APPROVAL means review protected customer data access. WINDOWS_VAULT means use the original Windows login or reconnect. THROTTLED means allow automatic retry.
- **Stopping**. Ctrl+C stops the local 3937 server including the WhatsApp queue consumer. To disable Shopify alone, stop the server, move the dedicated encrypted credential file to a secure location, then restart. Never share this file.
- **Storage**. Windows DPAPI protects the credentials at %LOCALAPPDATA%\Nasalux-WhatsApp\feb6kk-0j.myshopify.com.dpapi for the current user. Keep that login private. The token is in process memory, renewed before expiration on demand, with one retry after HTTP 401. Order summaries are kept in a private local SQLite file at data/staging/nasalux-3937/shopify-read.db. This cache is not encrypted by the application. Exclude it and all data directories from shared archives.
- **Recovery**. The working project already includes this update. Extract the source snapshot into a new folder only for recovery, install locked dependencies with npm ci, then run npm test. Restore staging settings separately and securely. Keep only one running 3937 receiver. A small pre-change source snapshot is available locally in backups/source-pre-shopify-reader-2026-12-14.

## Safety and verification

Only the 3937 launcher mounts the reader. Both local owner authentication and a dashboard session protect the controls. The public callback has no automation or dashboard routes. The Shopify client remains read-only. The WhatsApp database stores enrolled orders, customer numbers and messages. Keep it private.

On 14 December the Shopify Orders card showed 133. A separate in-memory check of the revised code against the local mirror matched all 133 order numbers with no extras or duplicates. Of these, 130 were COD, 3 prepaid and 16 cancelled. Live totals change over time. All 61 automated tests passed, including dry-run isolation, restart, cancellation, IST boundaries, migration, pagination, status updates, token renewal and error handling. A full 24-hour live token cycle has not yet elapsed.

Use isolated fixtures to test changes. Do not use customer orders to test the switch.
