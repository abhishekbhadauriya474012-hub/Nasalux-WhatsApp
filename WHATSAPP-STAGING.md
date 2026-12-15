# Nasalux WhatsApp staging test

Extract this folder separately from the existing demo. Requires Node 26 and cloudflared on Windows. The 3937 launcher supports read-only Shopify sync. Hermes is disabled in staging. Dashboard login uses the local owner credentials. No tunnel connects to the dashboard port.

1. Run Start-WhatsApp-Staging.cmd. First run creates data/staging/settings.env with private, randomly generated verification and owner credentials. Edit it locally. Enter your verified recipient as STAGING_PHONE (+91 followed by ten digits), Meta temporary access token, test sender's numeric Phone Number ID, App Secret and the Graph API version shown in your Meta dashboard (including the “v”). Retain the generated verify token, owner password and session secret. Keep this file on your computer.
2. In WhatsApp Manager check that both English Utility templates below are active on the same WhatsApp Business Account as the test sender. Use the exact approved language code. Restart staging after any changes to settings.env.
3. Run Start-WhatsApp-Staging.cmd again and keep it open. Dashboard: http://127.0.0.1:3110/staging. User: owner. Password: DASHBOARD_ADMIN_PASSWORD from the local settings file.
4. Run Start-WhatsApp-Callback.cmd and leave it open. It checks that the webhook-only listener is running on port 3111, starts a temporary HTTPS tunnel, prints the complete Meta Callback URL and saves it in data/staging/callback-url.txt. Use the current printed URL. Restarting the tunnel normally changes the URL.
5. Meta > WhatsApp > Configuration > Edit webhook. Paste the complete printed URL and use META_WEBHOOK_VERIFY_TOKEN from the same private settings file as the verify token. Verify and save, subscribe to messages and ensure the app is subscribed to the test sender's WABA.
6. Open the staging dashboard and click Create or view test order once. It sends a synthetic COD order NX-WA-STAGING-01 to the single allowlisted number. Reopening the order does not send a second initial message. Tap Confirm order on your phone. Watch for CUSTOMER_CONFIRMED and Reminders: stopped on the staging page. Need help pauses reminders and routes the order for review. The workflow ends at WhatsApp confirmation and customer support (no shipping or fulfillment actions are created).
7. For a no-response test, leave staging running and do not reply. Expect one initial request and two reminders (about 2 and 4 hours from the initial send). After the last reminder, the order stays AWAITING_CONFIRMATION with reminders stopped. No timeout hold or owner alert is created. Late confirmations still work. Stop both launcher windows to finish the test. A quick tunnel needs outbound access to Cloudflare. Meta delivery requires outbound access to graph.facebook.com. No credentials or recipient data are embedded in the download.

## COD confirmation and receipt

The current Nasalux test account uses these settings in data/staging/settings.env.

    META_TEMPLATE_LANGUAGE=en
    META_TEMPLATE_NAME=nasalux_cod_order_confirm
    META_CONFIRMED_TEMPLATE_NAME=nasalux_cod_order_confirmed

The receipt name defaults to the value above when omitted. Both templates take the same five body values in order (customer name, order number, items with quantity, formatted INR total and payment method). Only the first uses quick replies, with Confirm order first and Need help second.

After a verified Confirm order tap, the staging worker sends the receipt on its next cycle. Check the staging page for CUSTOMER_CONFIRMED, stopped reminders and OUTBOUND (confirmation receipt). A rejected receipt leaves the order confirmed and flags it for review. Duplicate confirmations do not send another receipt.

To retest after an earlier confirmation, restart Start-WhatsApp-Staging.cmd, keep the callback tunnel open, reload /staging and click Send fresh test order once. Use the buttons on the newest order only. Existing confirmations are never backfilled. Refresh the page after the receipt attempt to show the fresh order button again.

## Need help

Restart staging and refresh the page. If a previous test is already on hold for customer help, use **Send fresh test order**. Tap **Need help** on the newest unconfirmed order. Expect a single plain WhatsApp text acknowledging the request and promising a human follow-up on WhatsApp. The team must handle that follow-up manually.

Check for ON_HOLD, stopped reminders and an owner action. The staging page labels this text as OUTBOUND (help reply). Duplicate taps do not queue a second reply for the same order. Old help requests are not backfilled. A failed reply leaves the help request open for review.

## Verification and recovery

Run npm test for regression checks and simulated Meta round trips. These use temporary databases and a local transport for the WhatsApp requests.

A successful Meta API response with a real message ID marks the message sent. Delivery and read depend on callback events. An ambiguous send or interruption requires review and is not automatically replayed. If the initial send fails, check token, template approval, sender and recipient in Meta. Preserve the order database when investigating. For an entirely new independent staging run, stop both processes and move data/staging/orders.db and any accompanying -wal and -shm files together to a private backup folder before restarting.

## Manual WhatsApp replies

Restart Start-WhatsApp-Staging.cmd after updating. Keep the existing callback tunnel running. Choose **Send fresh test order**, tap **Need help** on the phone and wait for the acknowledgement. Choose **Open order dashboard** on the staging page and sign in with the dashboard password if prompted. The newest order opens directly. Use **Reply to Customer (WhatsApp)** just below the chat. **Send Reply** sends a real message to the verified test phone. Demo mode only simulates a reply.

A verified customer message or button tap received after this update opens a 24-hour reply window on the matching order. The dashboard checks for new messages while the order is open. For support chats, use the three actions below the reply box after sending any final message. A failure flags the order for review. If the outcome is unknown, check the test phone before resending. No manual reply is retried automatically.

## Finishing a support conversation

After **Need help** or a matched customer text, review the order number and the latest message. Select an action, then confirm your choice or choose **Go back**. A new customer message invalidates an outstanding choice.

- **Confirm Order** records the owner's confirmation from the chat and stops reminders. Use it only when the customer has agreed.
- **Cancel Order** cancels the local order. Shopify and supplier orders are unaffected.
- **End Conversation** closes the support thread and keeps the order status unchanged. An order on hold stays on hold. Separate operational alerts stay open.

These actions do not message the customer. The chat history stays visible. A new customer message matched to the order reopens the conversation. If several orders match, assign the reply from **WhatsApp Inbox** first. Reopening a chat does not undo cancellation or confirmation.
