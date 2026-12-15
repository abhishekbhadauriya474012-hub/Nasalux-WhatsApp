import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { getIntegrationStatus, loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';
import { MetaCloudWhatsAppProvider } from '../src/integrations/whatsappAdapter.ts';

function signShopify(body: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(body, 'utf8').digest('base64');
}

function signMeta(body: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

describe('Phase 4: Shopify and Meta WhatsApp', () => {
  const SHOPIFY_SECRET = 'test-shopify-webhook-secret';
  const META_APP_SECRET = 'test-meta-app-secret';
  const META_VERIFY_TOKEN = 'test-meta-verify-token';

  let tmpDir: string;
  let dbPath: string;
  let publicDir: string;
  let db: ReturnType<typeof createDatabase>;
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-phase4-'));
    dbPath = path.join(tmpDir, 'data', 'demo', 'nasalux-demo.db');
    publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<h1>Nasalux Phase 4 Test</h1>');

    const config = loadConfig({
      mode: 'demo',
      host: '127.0.0.1',
      port: 3000,
      publicBaseUrl: 'http://127.0.0.1:3000',
      dbPath,
      publicDir,
      mailboxMode: 'local',
      shopify: {
        shopDomain: 'nasalux.myshopify.com',
        accessToken: 'shpat_test_secret_do_not_expose',
        webhookSecret: SHOPIFY_SECRET,
        apiVersion: '2025-01',
      },
      meta: {
        accessToken: 'EAAG_test_secret_do_not_expose',
        phoneNumberId: '109876543210',
        appSecret: META_APP_SECRET,
        webhookVerifyToken: META_VERIFY_TOKEN,
        templateName: 'nasalux_order_confirmation',
        templateLanguage: 'en',
        apiVersion: 'v21.0',
      },
    });

    db = createDatabase(dbPath);
    const app = createApp({ db, config });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      db.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exposes integration status without secrets or dispatch controls', async () => {
    const res = await fetch(`${baseUrl}/api/integrations/status`);
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    assert.equal(bodyText.includes('shpat_test_secret_do_not_expose'), false);
    assert.equal(bodyText.includes('EAAG_test_secret_do_not_expose'), false);
    assert.equal(bodyText.includes(SHOPIFY_SECRET), false);
    assert.equal(bodyText.includes(META_APP_SECRET), false);

    const status = JSON.parse(bodyText) as Record<string, unknown>;
    assert.equal(status.shopifyConfigured, true);
    assert.equal(status.whatsappConfigured, true);
    assert.equal('dispatchProvider' in status, false);

    const liveUnconfigured = loadConfig({
      mode: 'live',
      dbPath: path.join(tmpDir, 'live.db'),
      shopify: {
        shopDomain: '',
        accessToken: '',
        webhookSecret: '',
        apiVersion: '2025-01',
      },
      meta: {
        accessToken: '',
        phoneNumberId: '',
        appSecret: '',
        webhookVerifyToken: '',
        templateName: 'nasalux_order_confirmation',
        templateLanguage: 'en',
        apiVersion: 'v21.0',
      },
    });
    const liveStatus = getIntegrationStatus(liveUnconfigured);
    assert.equal(liveStatus.shopifyReadOnly, true);
    assert.equal('liveDispatchEnabled' in liveStatus, false);
  });

  it('verifies Meta GET /webhooks/whatsapp challenge and rejects invalid HMAC signatures', async () => {
    const okChallenge = await fetch(
      `${baseUrl}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${META_VERIFY_TOKEN}&hub.challenge=987654321`,
    );
    assert.equal(okChallenge.status, 200);
    assert.equal(await okChallenge.text(), '987654321');

    const badChallenge = await fetch(
      `${baseUrl}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=987654321`,
    );
    assert.equal(badChallenge.status, 403);

    const badShopify = await fetch(`${baseUrl}/webhooks/shopify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shopify-topic': 'orders/create',
        'x-shopify-hmac-sha256': 'aW52YWxpZA==',
      },
      body: JSON.stringify({ id: 999 }),
    });
    assert.equal(badShopify.status, 401);

    const badMeta = await fetch(`${baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': 'sha256=deadbeef',
      },
      body: JSON.stringify({ object: 'whatsapp_business_account', entry: [] }),
    });
    assert.equal(badMeta.status, 401);
  });

  it('processes Shopify orders/create, duplicate replay, stale orders/updated, orders/cancelled, and orders/fulfilled', async () => {
    const shopifyCreatePayload = JSON.stringify({
      id: 88001122,
      name: '#NLX-SHP-101',
      created_at: '2026-12-11T10:00:00Z',
      updated_at: '2026-12-11T10:00:05Z',
      financial_status: 'pending',
      payment_gateway_names: ['Cash on Delivery (COD)'],
      total_price: '1299.00',
      phone: '+919876500101',
      customer: { first_name: 'Vikram', last_name: 'Joshi', phone: '+919876500101' },
      line_items: [{ title: 'Nasalux Magnetic Strips', quantity: 1, price: '1299.00' }],
    });

    const createRes = await fetch(`${baseUrl}/webhooks/shopify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shopify-topic': 'orders/create',
        'x-shopify-webhook-id': 'whk-shp-create-1',
        'x-shopify-hmac-sha256': signShopify(shopifyCreatePayload, SHOPIFY_SECRET),
      },
      body: shopifyCreatePayload,
    });
    assert.equal(createRes.status, 200);
    const createdWhk = (await createRes.json()) as {
      duplicate: boolean;
      orderId: string;
    };
    assert.equal(createdWhk.duplicate, false);
    const orderId = createdWhk.orderId;
    assert.ok(orderId);

    // Duplicate replay -> 200 duplicate=true, no second order
    const replayRes = await fetch(`${baseUrl}/webhooks/shopify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shopify-topic': 'orders/create',
        'x-shopify-webhook-id': 'whk-shp-create-1',
        'x-shopify-hmac-sha256': signShopify(shopifyCreatePayload, SHOPIFY_SECRET),
      },
      body: shopifyCreatePayload,
    });
    assert.equal(replayRes.status, 200);
    const replayed = (await replayRes.json()) as { duplicate: boolean };
    assert.equal(replayed.duplicate, true);

    const detail1 = (await (await fetch(`${baseUrl}/api/orders/${orderId}`)).json()) as {
      order: { confirmationStatus: string; shopifyOrderId: string };
    };
    assert.equal(detail1.order.shopifyOrderId, '88001122');
    assert.equal('nasaluxHoldIds' in detail1.order, false);

    // Stale orders/updated (older timestamp 09:59:00Z <= 10:00:05Z) -> IGNORED_STALE
    const staleUpdate = JSON.stringify({
      id: 88001122,
      updated_at: '2026-12-11T09:59:00Z',
      cancelled_at: '2026-12-11T09:59:00Z',
    });
    const staleRes = await fetch(`${baseUrl}/webhooks/shopify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shopify-topic': 'orders/updated',
        'x-shopify-webhook-id': 'whk-shp-stale-1',
        'x-shopify-hmac-sha256': signShopify(staleUpdate, SHOPIFY_SECRET),
      },
      body: staleUpdate,
    });
    const staleData = (await staleRes.json()) as { staleIgnored: boolean };
    assert.equal(staleData.staleIgnored, true);

    // Confirm via Meta webhook.
    const orderDetail = (await (await fetch(`${baseUrl}/api/orders/${orderId}`)).json()) as {
      order: { actionToken: string; phone: string };
      messages: Array<{ id: string }>;
    };

    // Set outbound message's externalMessageId to simulate Meta wamid
    const testWamid = 'wamid.HBgMOTE5ODc2NTAwMTAxFQIA';
    db.prepare('UPDATE messages SET external_message_id = ? WHERE id = ?').run(
      testWamid,
      orderDetail.messages[0].id,
    );

    // Meta webhook: READ status, then stale DELIVERED status (must NOT downgrade READ)
    const metaReadPayload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-1',
          changes: [
            {
              field: 'messages',
              value: {
                statuses: [{ id: testWamid, status: 'read', timestamp: '1796983260' }],
              },
            },
          ],
        },
      ],
    });
    await fetch(`${baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-delivery': 'meta-deliv-read-1',
        'x-hub-signature-256': signMeta(metaReadPayload, META_APP_SECRET),
      },
      body: metaReadPayload,
    });

    const metaStaleDelivered = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-1',
          changes: [
            {
              field: 'messages',
              value: {
                statuses: [{ id: testWamid, status: 'delivered', timestamp: '1796983210' }],
              },
            },
          ],
        },
      ],
    });
    const staleMetaRes = await fetch(`${baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-delivery': 'meta-deliv-stale-1',
        'x-hub-signature-256': signMeta(metaStaleDelivered, META_APP_SECRET),
      },
      body: metaStaleDelivered,
    });
    const staleMeta = (await staleMetaRes.json()) as { staleIgnored: number };
    assert.equal(staleMeta.staleIgnored, 1);

    const afterStaleMsg = (await (await fetch(`${baseUrl}/api/orders/${orderId}`)).json()) as {
      messages: Array<{ deliveryStatus: string; readStatusText: string }>;
    };
    assert.equal(afterStaleMsg.messages[0].deliveryStatus, 'READ');
    assert.equal(afterStaleMsg.messages[0].readStatusText, 'Read');

    // Meta interactive button tap with wrong sender phone -> rejected (not confirmed)
    const badSenderBtn = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                messages: [
                  {
                    id: 'wamid.in.bad',
                    from: '919999999999',
                    type: 'interactive',
                    interactive: {
                      type: 'button_reply',
                      button_reply: {
                        id: `confirm:${orderId}:${orderDetail.order.actionToken}`,
                        title: 'Confirm order',
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const badBtnRes = await fetch(`${baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-delivery': 'meta-btn-bad-1',
        'x-hub-signature-256': signMeta(badSenderBtn, META_APP_SECRET),
      },
      body: badSenderBtn,
    });
    const badBtnData = (await badBtnRes.json()) as { rejectedActions: number };
    assert.equal(badBtnData.rejectedActions, 1);

    // Valid button updates confirmation only.
    const validBtn = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                messages: [
                  {
                    id: 'wamid.in.ok1',
                    from: '919876500101',
                    type: 'interactive',
                    interactive: {
                      type: 'button_reply',
                      button_reply: {
                        id: `confirm:${orderId}:${orderDetail.order.actionToken}`,
                        title: 'Confirm order',
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const validBtnRes = await fetch(`${baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-delivery': 'meta-btn-ok-1',
        'x-hub-signature-256': signMeta(validBtn, META_APP_SECRET),
      },
      body: validBtn,
    });
    assert.equal(validBtnRes.status, 200);

    // Replay same Meta webhook -> duplicate=true
    const replayMetaRes = await fetch(`${baseUrl}/webhooks/whatsapp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-delivery': 'meta-btn-ok-1',
        'x-hub-signature-256': signMeta(validBtn, META_APP_SECRET),
      },
      body: validBtn,
    });
    assert.equal(((await replayMetaRes.json()) as { duplicate: boolean }).duplicate, true);

    // A fulfillment notification cannot change the confirmation or create an alert.
    const fulfilledPayload = JSON.stringify({
      id: 88001122,
      updated_at: '2026-12-11T12:00:00Z',
      fulfillments: [{ tracking_company: 'BlueDart', tracking_number: 'BD99887766' }],
    });
    const fulfilledRes = await fetch(`${baseUrl}/webhooks/shopify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shopify-topic': 'orders/fulfilled',
        'x-shopify-webhook-id': 'whk-shp-ful-1',
        'x-shopify-hmac-sha256': signShopify(fulfilledPayload, SHOPIFY_SECRET),
      },
      body: fulfilledPayload,
    });
    assert.equal(fulfilledRes.status, 200);
    const afterFulfill = (await (await fetch(`${baseUrl}/api/orders/${orderId}`)).json()) as {
      order: { confirmationStatus: string; remindersStopped: number };
      timeline: Array<{ eventType: string }>;
    };
    assert.equal(afterFulfill.order.confirmationStatus, 'CUSTOMER_CONFIRMED');
    assert.equal(afterFulfill.order.remindersStopped, 1);
    assert.equal('dispatchStatus' in afterFulfill.order, false);
    assert.ok(!afterFulfill.timeline.some(t => /FULFILLMENT|DISPATCH|SHIPMENT/.test(t.eventType)));

    // Shopify orders/cancelled on a second order cancels it
    const shp2Payload = JSON.stringify({
      id: 88001199,
      name: '#NLX-SHP-102',
      created_at: '2026-12-11T10:05:00Z',
      updated_at: '2026-12-11T10:05:00Z',
      financial_status: 'paid',
      total_price: '799.00',
      phone: '+919876500102',
      customer: { first_name: 'Neha', last_name: 'Kapoor' },
      line_items: [{ title: 'Strips', quantity: 1, price: '799.00' }],
    });
    const shp2Res = await fetch(`${baseUrl}/webhooks/shopify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shopify-topic': 'orders/create',
        'x-shopify-webhook-id': 'whk-shp-create-2',
        'x-shopify-hmac-sha256': signShopify(shp2Payload, SHOPIFY_SECRET),
      },
      body: shp2Payload,
    });
    const shp2Id = ((await shp2Res.json()) as { orderId: string }).orderId;

    const cancelWhkPayload = JSON.stringify({
      id: 88001199,
      updated_at: '2026-12-11T10:15:00Z',
      cancel_reason: 'customer',
    });
    await fetch(`${baseUrl}/webhooks/shopify`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shopify-topic': 'orders/cancelled',
        'x-shopify-webhook-id': 'whk-shp-cancel-2',
        'x-shopify-hmac-sha256': signShopify(cancelWhkPayload, SHOPIFY_SECRET),
      },
      body: cancelWhkPayload,
    });
    const shp2After = (await (await fetch(`${baseUrl}/api/orders/${shp2Id}`)).json()) as {
      order: { confirmationStatus: string; remindersStopped: number };
    };
    assert.equal(shp2After.order.confirmationStatus, 'CANCELLED');
    assert.equal(shp2After.order.remindersStopped, 1);
  });

  it('formats WhatsApp template payloads with a mocked provider', async () => {
    // Verify MetaCloudWhatsAppProvider formats official template payload cleanly
    let capturedMetaUrl = '';
    let capturedMetaBody: Record<string, unknown> = {};
    const metaProvider = new MetaCloudWhatsAppProvider(
      {
        accessToken: 'EAAG_mock',
        phoneNumberId: '123456',
        appSecret: META_APP_SECRET,
        webhookVerifyToken: META_VERIFY_TOKEN,
        templateName: 'nasalux_order_confirmation',
        templateLanguage: 'en',
        apiVersion: 'v21.0',
      },
      (async (url: string | URL | Request, init?: RequestInit) => {
        capturedMetaUrl = String(url);
        capturedMetaBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ messages: [{ id: 'wamid.live.mock1' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    );

    const sendRes = await metaProvider.sendConfirmationTemplate({
      order: {
        id: 'ord_mock',
        orderNumber: '#NLX-META',
        customerName: 'Meta User',
        phone: '+919876500999',
        paymentMethod: 'COD',
        amountInr: 799,
        items: [{ title: 'Strips', qty: 1, priceInr: 799 }],
        actionToken: 'tok123',
      } as never,
      messageId: 'msg_mock',
      attemptNumber: 1,
    });
    assert.equal(capturedMetaUrl, 'https://graph.facebook.com/v21.0/123456/messages');
    assert.equal(capturedMetaBody.type, 'template');
    assert.equal(sendRes.externalMessageId, 'wamid.live.mock1');
    assert.equal(sendRes.deliveryStatus, 'SENT');
  });
});
