import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadConfig, resolveDbPath } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';
import { createOrder } from '../src/orderService.ts';
import { normalizePhone } from '../src/utils.ts';

describe('Phase 1: Local Nasalux WhatsApp Order Flow', () => {
  let tmpDir: string;
  let dbPath: string;
  let publicDir: string;
  let db: ReturnType<typeof createDatabase>;
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-phase1-'));
    dbPath = path.join(tmpDir, 'data', 'demo', 'nasalux-demo.db');
    publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<h1>Nasalux Test</h1>');

    const config = loadConfig({
      mode: 'demo',
      host: '127.0.0.1',
      port: 3000,
      dbPath,
      publicDir,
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

  it('resolves separate demo vs live SQLite paths and normalizes Indian phone numbers', () => {
    const demoPath = resolveDbPath('demo', undefined, '/app');
    const livePath = resolveDbPath('live', undefined, '/app');
    assert.equal(demoPath, path.resolve('/app', 'data', 'demo', 'nasalux-demo.db'));
    assert.equal(livePath, path.resolve('/app', 'data', 'live', 'nasalux-live.db'));

    assert.equal(normalizePhone('9876543210'), '+919876543210');
    assert.equal(normalizePhone('09876543210'), '+919876543210');
    assert.equal(normalizePhone('+91 98765-43210'), '+919876543210');
  });

  it('serves static public/ at / and reports WAL mode on GET /api/health', async () => {
    const staticRes = await fetch(`${baseUrl}/`);
    assert.equal(staticRes.status, 200);
    const html = await staticRes.text();
    assert.match(html, /Nasalux Test/);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'demo');
    assert.equal(health.dbWalMode, true);
    assert.equal(health.dbPath, dbPath);
  });

  it('executes full COD order flow with button validation, double-confirm idempotency, confirmed queue, and 404 on removed dispatch endpoints', async () => {
    // 1. Create COD order
    const createRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Aarav Sharma',
        phone: '9876543210',
        paymentMethod: 'COD',
        amountInr: 1499,
        items: [{ title: 'Nasalux Magnetic Strips (30 Pack)', qty: 1, priceInr: 1499 }],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      ok: boolean;
      order: Record<string, unknown>;
      message: {
        body: string;
        buttons: Array<{ id: string; label: string; payload: string }>;
        actionToken: string;
      };
    };
    assert.equal(created.ok, true);
    const orderId = created.order.id as string;
    const actionToken = created.order.actionToken as string;
    assert.equal(created.order.phone, '+919876543210');
    assert.equal(created.order.paymentMethod, 'COD');
    assert.equal(created.order.confirmationStatus, 'AWAITING_CONFIRMATION');
    assert.equal('dispatchStatus' in created.order, false);
    assert.equal('carrier' in created.order, false);
    assert.equal('trackingNumber' in created.order, false);
    assert.equal('shippedAt' in created.order, false);
    assert.equal('nasaluxHoldIds' in created.order, false);
    assert.equal(created.order.needsAction, 0);
    assert.equal(created.order.attemptsCount, 1);

    // Check initial WhatsApp message content & interactive buttons
    assert.match(created.message.body, new RegExp(String(created.order.orderNumber)));
    assert.match(created.message.body, /Nasalux Magnetic Strips/);
    assert.match(created.message.body, /1,499/);
    assert.match(created.message.body, /Cash on Delivery \(COD\)/);
    assert.equal(created.message.buttons.length, 2);
    assert.deepEqual(
      created.message.buttons.map((b) => ({ id: b.id, label: b.label, payload: b.payload })),
      [
        { id: 'confirm', label: 'Confirm order', payload: `confirm:${orderId}:${actionToken}` },
        { id: 'help', label: 'Need help', payload: `help:${orderId}:${actionToken}` },
      ],
    );

    // 2. Reject invalid phone or invalid actionToken
    const badPhoneRes = await fetch(`${baseUrl}/api/simulator/whatsapp/button`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderId,
        buttonId: 'confirm',
        actionToken,
        fromPhone: '+919999999999',
      }),
    });
    assert.equal(badPhoneRes.status, 403);

    const badTokenRes = await fetch(`${baseUrl}/api/simulator/whatsapp/button`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderId,
        buttonId: 'confirm',
        actionToken: 'wrong-token',
        fromPhone: '+919876543210',
      }),
    });
    assert.equal(badTokenRes.status, 403);

    // 3. Old dispatch/shipment endpoints are removed and return 404
    const removedDispatchBefore = await fetch(`${baseUrl}/api/orders/${orderId}/dispatch-handoff`, {
      method: 'POST',
    });
    assert.equal(removedDispatchBefore.status, 404);

    const removedShipBefore = await fetch(`${baseUrl}/api/orders/${orderId}/simulate-shipment`, {
      method: 'POST',
    });
    assert.equal(removedShipBefore.status, 404);

    // 4. Confirm order via WhatsApp button (using 0-prefixed local phone to verify normalization)
    const confirm1Res = await fetch(`${baseUrl}/api/simulator/whatsapp/button`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderId,
        buttonId: 'confirm',
        actionToken,
        fromPhone: '09876543210',
      }),
    });
    assert.equal(confirm1Res.status, 200);
    const confirm1 = (await confirm1Res.json()) as {
      ok: boolean;
      idempotent: boolean;
      order: Record<string, unknown>;
    };
    assert.equal(confirm1.ok, true);
    assert.equal(confirm1.idempotent, false);
    assert.equal(confirm1.order.confirmationStatus, 'CUSTOMER_CONFIRMED');
    assert.equal(confirm1.order.confirmationSource, 'WHATSAPP');
    assert.equal(confirm1.order.remindersStopped, 1);
    assert.equal(confirm1.order.nextActionLabel, 'Confirmed');
    assert.equal('dispatchStatus' in confirm1.order, false);
    assert.equal('handoff' in confirm1, false);

    // 5. Double-click confirm must be strictly idempotent (zero duplicate messages, zero handoffs)
    const confirm2Res = await fetch(`${baseUrl}/api/simulator/whatsapp/button`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderId,
        buttonId: 'confirm',
        actionToken,
        fromPhone: '+919876543210',
      }),
    });
    assert.equal(confirm2Res.status, 200);
    const confirm2 = (await confirm2Res.json()) as {
      ok: boolean;
      idempotent: boolean;
      order: Record<string, unknown>;
    };
    assert.equal(confirm2.ok, true);
    assert.equal(confirm2.idempotent, true);
    assert.equal(confirm2.order.confirmationStatus, 'CUSTOMER_CONFIRMED');
    assert.equal('handoff' in confirm2, false);

    const detailAfterDoubleConfirm = (await (
      await fetch(`${baseUrl}/api/orders/${orderId}`)
    ).json()) as {
      order: Record<string, unknown>;
      messages: Array<Record<string, unknown>>;
      timeline: Array<Record<string, unknown>>;
    };
    assert.equal('handoffs' in detailAfterDoubleConfirm, false);
    assert.equal(detailAfterDoubleConfirm.messages.length, 2); // 1 outbound + 1 inbound
    assert.equal(
      (db.prepare('SELECT count(*) AS n FROM sqlite_master WHERE name=\'dispatch_handoffs\'').get() as { n: number }).n,
      0,
    );

    // 6. Removed dispatch/shipment endpoints remain 404 after confirmation
    const removedDispatchAfter = await fetch(`${baseUrl}/api/orders/${orderId}/dispatch-handoff`, {
      method: 'POST',
    });
    assert.equal(removedDispatchAfter.status, 404);

    const removedShipAfter = await fetch(`${baseUrl}/api/orders/${orderId}/simulate-shipment`, {
      method: 'POST',
    });
    assert.equal(removedShipAfter.status, 404);

    // 7. Confirmed order appears in ?queue=confirmed with clean queue counts
    const confirmedList = (await (
      await fetch(`${baseUrl}/api/orders?queue=confirmed`)
    ).json()) as {
      orders: Array<Record<string, unknown>>;
      counts: Record<string, number>;
    };
    assert.equal(confirmedList.orders.length, 1);
    assert.equal(confirmedList.orders[0].id, orderId);
    assert.deepEqual(confirmedList.counts, {
      needs_action: 0,
      awaiting: 0,
      confirmed: 1,
      on_hold: 0,
      customer_support: 0,
      all: 1,
    });
  });

  it('supports prepaid orders, Need Help -> ON_HOLD / needs_action queue, search, and restart persistence', async () => {
    // Create PREPAID order
    const prepaidRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-PRE-900',
        customerName: 'Meera Nair',
        phone: '+919123456789',
        paymentMethod: 'PREPAID',
        amountInr: 2299,
        items: [{ title: 'Nasalux Starter Kit', qty: 2, priceInr: 1149.5 }],
      }),
    });
    assert.equal(prepaidRes.status, 201);
    const prepaid = (await prepaidRes.json()) as {
      order: Record<string, unknown>;
      message: { body: string };
    };
    assert.equal(prepaid.order.paymentMethod, 'PREPAID');
    assert.equal(prepaid.order.confirmationStatus, 'AWAITING_CONFIRMATION');
    assert.equal('dispatchStatus' in prepaid.order, false);
    assert.match(prepaid.message.body, /Prepaid \(Paid Online\)/);

    const helpOrderId = prepaid.order.id as string;
    const helpToken = prepaid.order.actionToken as string;

    // Customer taps "Need help"
    const helpRes = await fetch(`${baseUrl}/api/simulator/whatsapp/button`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderId: helpOrderId,
        buttonId: 'help',
        actionToken: helpToken,
        fromPhone: '+919123456789',
      }),
    });
    assert.equal(helpRes.status, 200);
    const helpData = (await helpRes.json()) as {
      order: Record<string, unknown>;
    };
    assert.equal(helpData.order.confirmationStatus, 'ON_HOLD');
    assert.equal('dispatchStatus' in helpData.order, false);
    assert.equal(helpData.order.needsAction, 1);
    assert.equal(helpData.order.actionReason, 'CUSTOMER_REQUESTED_HELP');
    assert.equal(helpData.order.remindersStopped, 1);
    assert.equal('handoff' in helpData, false);

    // Queue filtering & search
    const supportRes = await fetch(`${baseUrl}/api/orders?queue=customer_support&q=Meera`);
    assert.equal(supportRes.status, 200);
    const supportData = (await supportRes.json()) as {
      orders: Array<Record<string, unknown>>;
      counts: Record<string, number>;
    };
    assert.equal(supportData.orders.length, 1);
    assert.equal(supportData.orders[0].id, helpOrderId);
    assert.equal(supportData.orders[0].visibilityState, 'CUSTOMER_SUPPORT');
    assert.deepEqual(supportData.counts, {
      needs_action: 0,
      awaiting: 0,
      confirmed: 1,
      on_hold: 0,
      customer_support: 1,
      all: 2,
    });

    // Verify persistence across simulated server + SQLite DB restart
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();

    db = createDatabase(dbPath);
    const restartedApp = createApp({
      db,
      config: loadConfig({ mode: 'demo', dbPath, publicDir }),
    });
    await new Promise<void>((resolve) => {
      server = restartedApp.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const afterRestartRes = await fetch(`${baseUrl}/api/orders/${helpOrderId}`);
    assert.equal(afterRestartRes.status, 200);
    const afterRestart = (await afterRestartRes.json()) as {
      order: Record<string, unknown>;
      messages: Array<Record<string, unknown>>;
      timeline: Array<Record<string, unknown>>;
    };
    assert.equal(afterRestart.order.orderNumber, '#NLX-PRE-900');
    assert.equal(afterRestart.order.confirmationStatus, 'ON_HOLD');
    assert.equal(afterRestart.messages.length, 2);
    assert.ok(afterRestart.timeline.length >= 4);
  });
});

it('supports old required columns without creating or changing legacy handoffs', () => {
  const db = createDatabase(':memory:');
  try {
    assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name='dispatch_status'").get(), undefined);
    db.exec(`ALTER TABLE orders ADD COLUMN dispatch_status TEXT NOT NULL CHECK(dispatch_status='BLOCKED');
      CREATE TABLE dispatch_handoffs (id TEXT PRIMARY KEY, status TEXT);
      INSERT INTO dispatch_handoffs VALUES ('old','PENDING');`);
    const config = loadConfig({ mode: 'demo', dbPath: ':memory:' });
    for (const whatsappOptIn of [true,false]) {
      const { order } = createOrder(db, {
        orderNumber: whatsappOptIn ? '#LEGACY1' : '#LEGACY2',
        customerName: 'Fixture', phone: '+919999990111', paymentMethod: 'COD',
        amountInr: 499, items: [{ title: 'Fixture', qty: 1, priceInr: 499 }], whatsappOptIn,
      }, config);
      assert.equal(order.confirmationStatus, whatsappOptIn ? 'AWAITING_CONFIRMATION' : 'ON_HOLD');
      assert.equal('dispatchStatus' in order, false);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM dispatch_handoffs').get()?.n, 1);
    assert.equal(db.prepare("SELECT status FROM dispatch_handoffs WHERE id='old'").get()?.status, 'PENDING');
  } finally { db.close(); }
});
