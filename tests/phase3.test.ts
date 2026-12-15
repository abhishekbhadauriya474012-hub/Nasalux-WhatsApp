import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';

describe('Phase 3: Owner Dashboard Backend Support & Actions', () => {
  let tmpDir: string;
  let dbPath: string;
  let publicDir: string;
  let db: ReturnType<typeof createDatabase>;
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-phase3-'));
    dbPath = path.join(tmpDir, 'data', 'demo', 'nasalux-demo.db');
    publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<h1>Nasalux Phase 3 Test</h1>');

    const config = loadConfig({
      mode: 'demo',
      host: '127.0.0.1',
      port: 3000,
      publicBaseUrl: 'http://127.0.0.1:3000',
      dbPath,
      publicDir,
      mailboxMode: 'local',
      hermes: {
        enabled: true,
        mode: 'http',
        endpoint: '',
        timeoutMs: 500,
        cliCommand: 'hermes',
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

  it('enriches OrderRecord summary fields and sorts needsAction/failed orders first', async () => {
    // 1. Create normal awaiting order
    const ord1Res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-P3-AWAIT',
        customerName: 'Waiting Customer',
        phone: '+919800001001',
        paymentMethod: 'COD',
        amountInr: 799,
        items: [{ title: 'Strips', qty: 1, priceInr: 799 }],
      }),
    });
    const ord1 = (await ord1Res.json()) as { order: Record<string, unknown> };
    assert.equal(ord1.order.lastDeliveryStatus, 'SENT');
    assert.equal(ord1.order.lastReadStatusText, 'Read status unknown');
    assert.equal(ord1.order.nextActionLabel, 'Send Reminder 2');
    assert.ok(ord1.order.nextActionAt);
    assert.match(String(ord1.order.nextActionTimeIst), /IST$/);
    assert.equal(ord1.order.isOverdue, false);
    assert.equal(ord1.order.confirmationBadge, null);
    assert.match(String(ord1.order.shopifyOrderUrl), /%23NLX-P3-AWAIT/);

    // 2. Create order with missing phone -> needsAction=1
    const ord2Res = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-P3-ACT',
        customerName: 'Action Needed Customer',
        phone: '',
        paymentMethod: 'PREPAID',
        amountInr: 1299,
        items: [{ title: 'Kit', qty: 1, priceInr: 1299 }],
      }),
    });
    const ord2 = (await ord2Res.json()) as { order: Record<string, unknown> };
    assert.equal(ord2.order.lastDeliveryStatus, 'NONE');
    assert.equal(ord2.order.lastReadStatusText, 'N/A');
    assert.equal(ord2.order.nextActionLabel, 'Owner Action Needed');
    assert.equal(ord2.order.nextActionAt, null);
    assert.equal(ord2.order.nextActionTimeIst, null);

    // 3. Create another awaiting order AFTER ord2, then verify queue=all sorts needsAction=1 first
    await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-P3-AWAIT2',
        customerName: 'Newer Waiting',
        phone: '+919800001002',
        paymentMethod: 'COD',
        amountInr: 799,
        items: [{ title: 'Strips', qty: 1, priceInr: 799 }],
      }),
    });

    const allList = (await (await fetch(`${baseUrl}/api/orders?queue=all`)).json()) as {
      orders: Array<Record<string, unknown>>;
    };
    assert.equal(allList.orders[0].orderNumber, '#NLX-P3-ACT');
  });

  it('supports manual phone confirmation (required note), WhatsApp vs Phone badges, and confirmed queue with zero extra customer messages', async () => {
    // Create order and trigger ON_HOLD via free-text reply so an open alert exists
    const ordRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-P3-PHONE',
        customerName: 'Phone Confirm User',
        phone: '+919800001010',
        paymentMethod: 'COD',
        amountInr: 999,
        items: [{ title: 'Strips', qty: 1, priceInr: 999 }],
      }),
    });
    const created = (await ordRes.json()) as { order: { id: string; phone: string } };

    await fetch(`${baseUrl}/api/simulator/whatsapp/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromPhone: created.order.phone, text: 'Call me first' }),
    });

    // Blank note must fail with 400
    const badPhoneConfirm = await fetch(`${baseUrl}/api/orders/${created.order.id}/phone-confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: '   ' }),
    });
    assert.equal(badPhoneConfirm.status, 400);

    // Valid phone confirm note -> CUSTOMER_CONFIRMED (PHONE_MANUAL), resolves open alert, 0 extra messages
    const detailBefore = (await (
      await fetch(`${baseUrl}/api/orders/${created.order.id}`)
    ).json()) as { messages: unknown[] };
    const msgCountBefore = detailBefore.messages.length;

    const phoneConfirmRes = await fetch(`${baseUrl}/api/orders/${created.order.id}/phone-confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'Spoke to customer on call, confirmed COD ₹999' }),
    });
    assert.equal(phoneConfirmRes.status, 200);
    const phoneConfirmed = (await phoneConfirmRes.json()) as {
      idempotent: boolean;
      order: Record<string, unknown>;
    };
    assert.equal(phoneConfirmed.idempotent, false);
    assert.equal(phoneConfirmed.order.confirmationStatus, 'CUSTOMER_CONFIRMED');
    assert.equal(phoneConfirmed.order.confirmationSource, 'PHONE_MANUAL');
    assert.equal(phoneConfirmed.order.confirmationBadge, 'Phone Confirmed (Manual)');
    assert.equal(
      phoneConfirmed.order.confirmationNote,
      'Spoke to customer on call, confirmed COD ₹999',
    );
    assert.equal(phoneConfirmed.order.needsAction, 0);
    assert.equal(phoneConfirmed.order.nextActionLabel, 'Confirmed');
    assert.equal('dispatchStatus' in phoneConfirmed.order, false);
    assert.equal('handoff' in phoneConfirmed, false);

    // Verify WhatsApp-confirmed order gets distinct WhatsApp Confirmed badge
    const waOrd = (await (
      await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          orderNumber: '#NLX-P3-WA',
          customerName: 'WA Confirm User',
          phone: '+919800001011',
          paymentMethod: 'PREPAID',
          amountInr: 799,
          items: [{ title: 'Strips', qty: 1, priceInr: 799 }],
        }),
      })
    ).json()) as { order: { id: string; actionToken: string; phone: string } };
    const waConfirmRes = await fetch(`${baseUrl}/api/simulator/whatsapp/button`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderId: waOrd.order.id,
        buttonId: 'confirm',
        actionToken: waOrd.order.actionToken,
        fromPhone: waOrd.order.phone,
      }),
    });
    const waConfirmed = (await waConfirmRes.json()) as { order: Record<string, unknown> };
    assert.equal(waConfirmed.order.confirmationBadge, 'WhatsApp Confirmed');
    assert.equal(waConfirmed.order.nextActionLabel, 'Confirmed');

    // Old dispatch endpoint returns 404 and sends 0 customer messages
    const removedHandoffRes = await fetch(
      `${baseUrl}/api/orders/${created.order.id}/dispatch-handoff`,
      { method: 'POST' },
    );
    assert.equal(removedHandoffRes.status, 404);

    const detailAfter = (await (
      await fetch(`${baseUrl}/api/orders/${created.order.id}`)
    ).json()) as {
      messages: unknown[];
      timeline: Array<{ eventType: string }>;
    };
    assert.equal(detailAfter.messages.length, msgCountBefore);
    assert.equal('handoffs' in detailAfter, false);
    assert.ok(detailAfter.timeline.some((e) => e.eventType === 'PHONE_CONFIRMED'));

    const confirmedQueue = (await (
      await fetch(`${baseUrl}/api/orders?queue=confirmed`)
    ).json()) as {
      orders: Array<{ id: string }>;
      counts: Record<string, number>;
    };
    assert.equal(confirmedQueue.counts.confirmed, 2);
    assert.ok(confirmedQueue.orders.some((o) => o.id === created.order.id));
    assert.ok(confirmedQueue.orders.some((o) => o.id === waOrd.order.id));
  });

  it('supports owner-reply, pause/resume reminders, and resolve-action', async () => {
    const ordRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-P3-OPS',
        customerName: 'Ops Actions User',
        phone: '+919800001020',
        paymentMethod: 'COD',
        amountInr: 1499,
        items: [{ title: 'Kit', qty: 1, priceInr: 1499 }],
      }),
    });
    const created = (await ordRes.json()) as { order: { id: string; phone: string } };

    // Pause reminders -> nextActionLabel='Paused', advancing +12h sends 0 reminders
    const pauseRes = await fetch(`${baseUrl}/api/orders/${created.order.id}/pause-reminders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Customer traveling' }),
    });
    assert.equal(pauseRes.status, 200);
    const paused = (await pauseRes.json()) as { order: Record<string, unknown> };
    assert.equal(paused.order.remindersStopped, 1);
    assert.equal(paused.order.nextActionLabel, 'Paused');
    assert.equal(paused.order.nextActionAt, null);

    const tickWhilePaused = (await (
      await fetch(`${baseUrl}/api/demo/clock/advance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hours: 12 }),
      })
    ).json()) as { tickResult: { actions: Array<{ orderId: string }> } };
    assert.equal(
      tickWhilePaused.tickResult.actions.some((a) => a.orderId === created.order.id),
      false,
    );
    const afterPauseTick = (await (
      await fetch(`${baseUrl}/api/orders/${created.order.id}`)
    ).json()) as { order: { attemptsCount: number } };
    assert.equal(afterPauseTick.order.attemptsCount, 1);

    // Resume reminders -> schedules next reminder forward
    const resumeRes = await fetch(`${baseUrl}/api/orders/${created.order.id}/resume-reminders`, {
      method: 'POST',
    });
    assert.equal(resumeRes.status, 200);
    const resumed = (await resumeRes.json()) as { order: Record<string, unknown> };
    assert.equal(resumed.order.remindersStopped, 0);
    assert.equal(resumed.order.nextActionLabel, 'Send Reminder 2');
    assert.ok(resumed.order.nextActionAt);

    // Free-text reply sets ON_HOLD + needsAction=1; owner-reply sends outbound WhatsApp message & clears needsAction
    await fetch(`${baseUrl}/api/simulator/whatsapp/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        fromPhone: created.order.phone,
        text: 'Please change flat number to 402',
      }),
    });

    const badOwnerReply = await fetch(`${baseUrl}/api/orders/${created.order.id}/owner-reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: ' ' }),
    });
    assert.equal(badOwnerReply.status, 400);

    const ownerReplyRes = await fetch(`${baseUrl}/api/orders/${created.order.id}/owner-reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Updated your flat number to 402! Please tap Confirm when ready.',
        resolveAction: false,
      }),
    });
    assert.equal(ownerReplyRes.status, 200);
    const replied = (await ownerReplyRes.json()) as {
      order: Record<string, unknown>;
      message: { direction: string; body: string };
    };
    assert.equal(replied.message.direction, 'OUTBOUND');
    assert.equal(replied.order.needsAction, 1);

    // Resolve action explicitly with note -> clears needsAction=0 without changing confirmationStatus
    const badResolve = await fetch(`${baseUrl}/api/orders/${created.order.id}/resolve-action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: '' }),
    });
    assert.equal(badResolve.status, 400);

    const resolveRes = await fetch(`${baseUrl}/api/orders/${created.order.id}/resolve-action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'Address updated in Shopify to Flat 402' }),
    });
    assert.equal(resolveRes.status, 200);
    const resolved = (await resolveRes.json()) as { order: Record<string, unknown> };
    assert.equal(resolved.order.needsAction, 0);
    assert.equal(resolved.order.confirmationStatus, 'ON_HOLD');

    // Resuming reminders on ON_HOLD order should return 409
    const badResume = await fetch(`${baseUrl}/api/orders/${created.order.id}/resume-reminders`, {
      method: 'POST',
    });
    assert.equal(badResume.status, 409);

    await fetch(`${baseUrl}/api/demo/clock/reset`, { method: 'POST' });
  });
});
