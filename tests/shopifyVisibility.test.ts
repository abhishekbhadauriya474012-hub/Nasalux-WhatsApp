import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';
import { ShopifyReader, SHOP_DOMAIN } from '../src/integrations/shopifyClient.ts';
import { ShopifySync } from '../src/integrations/shopifySync.ts';
import { processMetaWhatsAppWebhook } from '../src/integrations/whatsappAdapter.ts';
import { NASALUX_SENDER_ID, stagingServices } from '../src/staging.ts';

interface MockOrderSpec {
  id: string;
  num: number;
  name: string;
  customerName: string;
  phone: string | null;
  shippingPhone?: string | null;
  consent: 'Yes' | 'No' | null;
  cod: boolean;
  financial: string;
  fulfillment: string;
  cancelledAt: string | null;
  createdAt: number;
  updatedAt: number;
  amount: string;
}

function makeGraphqlOrder(spec: MockOrderSpec) {
  return {
    id: spec.id,
    name: spec.name,
    createdAt: new Date(spec.createdAt).toISOString(),
    updatedAt: new Date(spec.updatedAt).toISOString(),
    cancelledAt: spec.cancelledAt,
    test: false,
    displayFinancialStatus: spec.financial,
    displayFulfillmentStatus: spec.fulfillment,
    paymentGatewayNames: spec.cod ? ['Cash on Delivery (COD)'] : ['UPI'],
    totalPriceSet: { shopMoney: { amount: spec.amount, currencyCode: 'INR' } },
    currentTotalPriceSet: { shopMoney: { amount: spec.amount, currencyCode: 'INR' } },
    phone: spec.phone,
    shippingAddress: { name: spec.customerName, phone: spec.shippingPhone ?? spec.phone },
    billingAddress: { name: spec.customerName, phone: null },
    customAttributes: spec.consent ? [{ key: 'whatsapp_sms_consent', value: spec.consent }] : [],
    lineItems: {
      pageInfo: { hasNextPage: false },
      nodes: [{ title: 'Nasalux Snoring Strip', currentQuantity: 1, originalUnitPriceSet: { shopMoney: { amount: spec.amount } } }],
    },
  };
}

test('Shopify order visibility (#1304 + 9 states), non-retroactive automation, hold release, consent fix & chat access', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nx-vis-'));
  const dbPath = join(dir, 'orders.db');
  const syncPath = join(dir, 'shopify.db');
  const partner = '+919999990123';
  const baseTime = Date.UTC(2026, 11, 14, 10, 0, 0);
  let now = baseTime;

  const ordersMap = new Map<string, MockOrderSpec>();
  const addSpec = (s: MockOrderSpec) => ordersMap.set(s.id, s);

  // Older historical & #1301 orders -> must NOT appear on dashboard
  addSpec({
    id: 'gid://shopify/Order/1299',
    num: 1299,
    name: '#1299',
    customerName: 'Old Historical',
    phone: partner,
    consent: 'Yes',
    cod: true,
    financial: 'PENDING',
    fulfillment: 'UNFULFILLED',
    cancelledAt: null,
    createdAt: baseTime - 7200_000,
    updatedAt: baseTime - 7200_000,
    amount: '499',
  });
  addSpec({
    id: 'gid://shopify/Order/1301',
    num: 1301,
    name: '#1301',
    customerName: 'Excluded 1301',
    phone: partner,
    consent: 'Yes',
    cod: true,
    financial: 'PENDING',
    fulfillment: 'UNFULFILLED',
    cancelledAt: null,
    createdAt: baseTime + 1000,
    updatedAt: baseTime + 1000,
    amount: '499',
  });
  // Existing anchor #1304 -> visible on dashboard with 0 sends
  addSpec({
    id: 'gid://shopify/Order/1304',
    num: 1304,
    name: '#1304',
    customerName: 'Anchor Order',
    phone: '+919888881304',
    consent: 'Yes',
    cod: true,
    financial: 'PENDING',
    fulfillment: 'UNFULFILLED',
    cancelledAt: null,
    createdAt: baseTime - 600_000,
    updatedAt: baseTime - 600_000,
    amount: '799',
  });
  // Subsequent real COD orders created while Automation is OFF
  addSpec({
    id: 'gid://shopify/Order/1305',
    num: 1305,
    name: '#1305',
    customerName: 'Asha AutoOff',
    phone: '+919888881305',
    consent: 'Yes',
    cod: true,
    financial: 'PENDING',
    fulfillment: 'UNFULFILLED',
    cancelledAt: null,
    createdAt: baseTime + 2000,
    updatedAt: baseTime + 2000,
    amount: '599',
  });
  addSpec({
    id: 'gid://shopify/Order/1306',
    num: 1306,
    name: '#1306',
    customerName: 'Rohan NoConsent',
    phone: '+919888881306',
    consent: 'No',
    cod: true,
    financial: 'PENDING',
    fulfillment: 'UNFULFILLED',
    cancelledAt: null,
    createdAt: baseTime + 3000,
    updatedAt: baseTime + 3000,
    amount: '649',
  });
  addSpec({
    id: 'gid://shopify/Order/1307',
    num: 1307,
    name: '#1307',
    customerName: 'Neha BadPhone',
    phone: null,
    shippingPhone: null,
    consent: 'Yes',
    cod: true,
    financial: 'PENDING',
    fulfillment: 'UNFULFILLED',
    cancelledAt: null,
    createdAt: baseTime + 4000,
    updatedAt: baseTime + 4000,
    amount: '899',
  });
  addSpec({
    id: 'gid://shopify/Order/1308',
    num: 1308,
    name: '#1308',
    customerName: 'Kabir OnHold',
    phone: '+919888881308',
    consent: 'Yes',
    cod: true,
    financial: 'PENDING',
    fulfillment: 'ON_HOLD',
    cancelledAt: null,
    createdAt: baseTime + 5000,
    updatedAt: baseTime + 5000,
    amount: '999',
  });
  // Pure prepaid order -> excluded
  addSpec({
    id: 'gid://shopify/Order/1309',
    num: 1309,
    name: '#1309',
    customerName: 'Pure Prepaid',
    phone: '+919888881309',
    consent: 'Yes',
    cod: false,
    financial: 'PAID',
    fulfillment: 'UNFULFILLED',
    cancelledAt: null,
    createdAt: baseTime + 6000,
    updatedAt: baseTime + 6000,
    amount: '499',
  });

  const reader = new ShopifyReader(
    async () => ({ clientId: 'shopify-vis-client-01', clientSecret: 'shopify-vis-secret-0123' }),
    async (url, req) => {
      if (String(url).endsWith('access_token')) {
        return Response.json({ access_token: 'tok', expires_in: 3600 });
      }
      const body = JSON.parse(String(req?.body));
      if (body.query.includes('CodOrder')) {
        // This installation can read orders, not standalone customer profiles.
        if (/\bcustomer\s*\{/.test(body.query)) {
          return Response.json({ errors: [{ message: 'Access denied for customer field. Required access: read_customers' }] });
        }
        const spec = ordersMap.get(body.variables.id);
        return Response.json({
          data: {
            shop: { myshopifyDomain: SHOP_DOMAIN },
            currentAppInstallation: { accessScopes: [{ handle: 'read_orders' }] },
            order: spec ? makeGraphqlOrder(spec) : null,
          },
        });
      }
      return Response.json({
        data: {
          shop: { myshopifyDomain: SHOP_DOMAIN },
          currentAppInstallation: { accessScopes: [{ handle: 'read_orders' }] },
          orders: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: Array.from(ordersMap.values()).map(makeGraphqlOrder),
          },
        },
      });
    },
  );

  const config = loadConfig({
    mode: 'live',
    stagingRecipient: '+919999991234',
    dbPath,
    dashboardAuth: { enabled: true, adminPassword: 'test-password', sessionSecret: 'test-session' },
    mailboxMode: 'local',
    meta: {
      phoneNumberId: NASALUX_SENDER_ID,
      appSecret: 'fixture',
      accessToken: 'fixture',
      webhookVerifyToken: 'fixture',
      apiVersion: 'v25.0',
      templateLanguage: 'en',
      templateName: 'nasalux_cod_order_confirm',
      confirmedTemplateName: 'nasalux_cod_order_confirmed',
    },
  });
  config.verifiedSender = '+919999993937';

  let mirror = new ShopifySync(syncPath, () => ({ key: 'vis', reader }), () => now);
  let db = createDatabase(dbPath);
  const sends: Array<{ to: string; orderNumber: string }> = [];
  let service = stagingServices(
    db,
    config,
    async (_u, req) => {
      const payload = JSON.parse(String(req?.body));
      sends.push({
        to: payload.to,
        orderNumber: payload.template?.components?.[0]?.parameters?.[1]?.text ?? '',
      });
      return Response.json({ messages: [{ id: `wamid.vis.${sends.length}` }] });
    },
    async () => true,
    mirror,
    () => now,
  );
  let owner = service.owner.listen(0, '127.0.0.1');
  t.after(() => {
    try { owner.close(); } catch {}
    try { service.close(); } catch {}
    try { mirror.stop(); } catch {}
    try { db.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  await once(owner, 'listening');

  const getHeaders = async (srv = owner) => {
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const basic = { origin, authorization: 'Basic ' + Buffer.from('owner:test-password').toString('base64') };
    const login = await fetch(`${origin}/api/auth/login`, {
      method: 'POST',
      headers: { ...basic, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-password' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    return { origin, headers: { ...basic, cookie } };
  };

  // Phase A: Sync with Automation OFF
  now = baseTime + 10_000;
  await mirror.sync();
  await service.tick();
  assert.equal(sends.length, 0, 'No WhatsApp messages sent while Automation is OFF');

  let authCtx = await getHeaders();
  let listRes = await (await fetch(`${authCtx.origin}/api/orders?queue=all`, { headers: authCtx.headers })).json() as {
    orders: Array<Record<string, any>>;
    counts: Record<string, number>;
  };

  const byNum = (num: string) => listRes.orders.find((o) => o.orderNumber === num);
  assert.equal(byNum('#1299'), undefined, 'Older historical order excluded');
  assert.equal(byNum('#1301'), undefined, '#1301 excluded');
  assert.equal(byNum('#1309'), undefined, 'Pre-existing prepaid order excluded');
  assert.equal(byNum('#1304')?.visibilityState, 'AUTOMATION_OFF');
  assert.equal(byNum('#1305')?.visibilityState, 'AUTOMATION_OFF');
  assert.equal(byNum('#1305')?.skipReason, 'Automation OFF');
  assert.equal(byNum('#1306')?.visibilityState, 'NEEDS_ACTION');
  assert.equal(byNum('#1306')?.skipReason, 'WhatsApp consent missing');
  assert.equal(byNum('#1307')?.visibilityState, 'NEEDS_ACTION');
  assert.match(String(byNum('#1307')?.skipReason), /Invalid or missing phone/);
  assert.equal(byNum('#1308')?.visibilityState, 'ON_HOLD');
  assert.equal(byNum('#1308')?.skipReason, 'Shopify ON_HOLD');

  assert.deepEqual(listRes.counts, {
    needs_action: 2,
    awaiting: 0,
    confirmed: 0,
    on_hold: 1,
    customer_support: 0,
    all: 5,
  });

  // Verify clicking/opening ANY order chat panel works with 0 outbound sends
  for (const num of ['#1304', '#1305', '#1306', '#1307', '#1308']) {
    const order = byNum(num)!;
    const detail = await (
      await fetch(`${authCtx.origin}/api/orders/${order.id}`, { headers: authCtx.headers })
    ).json() as { order: any; messages: any[]; replyBlocked: string | null };
    assert.equal(detail.order.orderNumber, num);
    assert.equal(detail.order.customerName, ordersMap.get('gid://shopify/Order/' + num.slice(1))!.customerName);
    assert.equal(detail.messages.length, 0);
    assert.ok(detail.replyBlocked, `Expected clear replyBlocked message for ${num}`);
  }
  assert.equal(sends.length, 0, 'Opening chat panels never triggers a message');

  // Now enable Automation at baseTime + 20_000 (cleanAt is fresh from tick above)
  now += 10_000;
  assert.equal(service.automation?.change(true, 0)?.enabled, true);

  // Phase B: Add post-enable orders (#1310 eligible, #1311 ON_HOLD, #1312 consent missing)
  now += 5_000;
  const postCreatedAt = now;
  addSpec({
    id: 'gid://shopify/Order/1310',
    num: 1310,
    name: '#1310',
    customerName: 'Vikram Confirm',
    phone: partner,
    consent: 'Yes',
    cod: true,
    financial: 'PENDING',
    fulfillment: 'UNFULFILLED',
    cancelledAt: null,
    createdAt: postCreatedAt - 1000,
    updatedAt: postCreatedAt - 1000,
    amount: '1199',
  });
  addSpec({
    id: 'gid://shopify/Order/1311',
    num: 1311,
    name: '#1311',
    customerName: 'Sana HoldRelease',
    phone: '+919888881311',
    consent: 'Yes',
    cod: true,
    financial: 'PENDING',
    fulfillment: 'ON_HOLD',
    cancelledAt: null,
    createdAt: postCreatedAt - 500,
    updatedAt: postCreatedAt - 500,
    amount: '749',
  });
  addSpec({
    id: 'gid://shopify/Order/1312',
    num: 1312,
    name: '#1312',
    customerName: 'Priya ConsentFix',
    phone: '+919888881312',
    consent: 'No',
    cod: true,
    financial: 'PENDING',
    fulfillment: 'UNFULFILLED',
    cancelledAt: null,
    createdAt: postCreatedAt,
    updatedAt: postCreatedAt,
    amount: '549',
  });

  await mirror.sync();
  await service.tick();
  assert.deepEqual(
    sends.map((s) => s.orderNumber),
    ['#1310'],
    'Only post-enable eligible #1310 sent; #1304 and #1305 never sent retrospectively',
  );

  // Release #1311 ON_HOLD, update #1312 consent -> Yes, convert #1305 -> Prepaid, cancel #1306
  now += 5000;
  ordersMap.set('gid://shopify/Order/1311', {
    ...ordersMap.get('gid://shopify/Order/1311')!,
    fulfillment: 'UNFULFILLED',
    updatedAt: now,
  });
  ordersMap.set('gid://shopify/Order/1312', {
    ...ordersMap.get('gid://shopify/Order/1312')!,
    consent: 'Yes',
    updatedAt: now,
  });
  ordersMap.set('gid://shopify/Order/1305', {
    ...ordersMap.get('gid://shopify/Order/1305')!,
    cod: false,
    financial: 'PAID',
    updatedAt: now,
  });
  ordersMap.set('gid://shopify/Order/1306', {
    ...ordersMap.get('gid://shopify/Order/1306')!,
    cancelledAt: new Date(now).toISOString(),
    updatedAt: now,
  });

  await mirror.sync();
  await service.tick();
  assert.deepEqual(
    sends.map((s) => s.orderNumber),
    ['#1310', '#1311', '#1312'],
    'Hold release and consent fix enrolled automatically without duplicating #1310',
  );

  listRes = await (await fetch(`${authCtx.origin}/api/orders?queue=all`, { headers: authCtx.headers })).json() as {
    orders: Array<Record<string, any>>;
    counts: Record<string, number>;
  };
  assert.equal(byNum('#1305')?.visibilityState, 'PREPAID');
  assert.equal(byNum('#1306')?.visibilityState, 'CANCELLED');
  assert.equal(byNum('#1310')?.visibilityState, 'AWAITING_CONFIRMATION');
  assert.equal(byNum('#1311')?.visibilityState, 'AWAITING_CONFIRMATION');
  assert.equal(byNum('#1312')?.visibilityState, 'AWAITING_CONFIRMATION');

  // Confirm #1310 & fail #1311 delivery via Meta webhook
  const msg1310 = db
    .prepare("SELECT action_token FROM messages WHERE order_id = ? AND template_name = 'order_confirmation_v1'")
    .get(byNum('#1310')!.id) as { action_token: string };
  const hook = async (value: object) => {
    const body = Buffer.from(
      JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: NASALUX_SENDER_ID }, ...value } }] }],
      }),
    );
    await processMetaWhatsAppWebhook(db, config, body, {
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', 'fixture').update(body).digest('hex'),
    });
    await service.tick();
  };
  await hook({
    messages: [
      {
        id: 'wamid.in.confirm1310',
        from: partner.slice(1),
        type: 'button',
        timestamp: String(Math.floor(now / 1000)),
        button: { payload: `confirm:${byNum('#1310')!.id}:${msg1310.action_token}` },
      },
    ],
  });
  await hook({
    statuses: [
      {
        recipient_id: '919888881311',
        id: 'wamid.vis.2',
        status: 'failed',
        errors: [{ code: 131026, message: 'Message undeliverable' }],
      },
    ],
  });

  // Need Help on #1312 -> Customer Support
  const msg1312 = db
    .prepare("SELECT action_token FROM messages WHERE order_id = ? AND template_name = 'order_confirmation_v1'")
    .get(byNum('#1312')!.id) as { action_token: string };
  await hook({
    messages: [
      {
        id: 'wamid.in.help1312',
        from: '919888881312',
        type: 'button',
        timestamp: String(Math.floor(now / 1000)),
        button: { payload: `help:${byNum('#1312')!.id}:${msg1312.action_token}` },
      },
    ],
  });

  // Phase C: Restart persistence & duplicate prevention
  owner.close();
  service.close();
  mirror.stop();
  db.close();

  mirror = new ShopifySync(syncPath, () => ({ key: 'vis', reader }), () => now);
  db = createDatabase(dbPath);
  service = stagingServices(
    db,
    config,
    async () => {
      throw new Error('No duplicate send allowed after restart');
    },
    async () => true,
    mirror,
    () => now,
  );
  owner = service.owner.listen(0, '127.0.0.1');
  await once(owner, 'listening');

  await mirror.sync();
  await service.tick();

  authCtx = await getHeaders(owner);
  listRes = await (await fetch(`${authCtx.origin}/api/orders?queue=all`, { headers: authCtx.headers })).json() as {
    orders: Array<Record<string, any>>;
    counts: Record<string, number>;
  };

  assert.equal(listRes.orders.length, 8, 'Restart must not duplicate any Shopify orders');
  assert.equal(byNum('#1310')?.visibilityState, 'CONFIRMED');
  assert.equal(byNum('#1311')?.visibilityState, 'NEEDS_ACTION');
  assert.match(String(byNum('#1311')?.actionReason), /Message undeliverable/);
  assert.equal(byNum('#1312')?.visibilityState, 'CUSTOMER_SUPPORT');
  assert.deepEqual(listRes.counts, {
    needs_action: 2, // #1307 missing phone, #1311 delivery failed
    awaiting: 0,
    confirmed: 1, // #1310
    on_hold: 1, // #1308
    customer_support: 1, // #1312
    all: 8,
  });
});
