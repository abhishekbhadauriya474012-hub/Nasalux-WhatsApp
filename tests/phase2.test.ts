import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';

describe('Phase 2: Reminders, Customer Replies, Demo Clock & Owner Alerts', () => {
  let tmpDir: string;
  let dbPath: string;
  let publicDir: string;
  let db: ReturnType<typeof createDatabase>;
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-phase2-'));
    dbPath = path.join(tmpDir, 'data', 'demo', 'nasalux-demo.db');
    publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<h1>Nasalux Phase 2 Test</h1>');

    const config = loadConfig({
      mode: 'demo',
      host: '127.0.0.1',
      port: 3000,
      publicBaseUrl: 'http://127.0.0.1:3000',
      dbPath,
      publicDir,
      mailboxMode: 'local',
      ownerAlertEmail: 'owner@nasalux.store',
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

  it('stops after two reminders at +2h and +4h without placing silent orders on hold', async () => {
    // Verify default timings
    const timingsRes = await fetch(`${baseUrl}/api/settings/timings`);
    assert.equal(timingsRes.status, 200);
    const timings = (await timingsRes.json()) as Record<string, unknown>;
    assert.equal(timings.reminder1DelayMinutes, 120);
    assert.equal(timings.reminder2DelayMinutes, 240);

    // Fix virtual clock at a clean anchor
    const setClockRes = await fetch(`${baseUrl}/api/demo/clock/set`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ isoTime: '2026-12-11T06:00:00.000Z', runScheduler: false }),
    });
    assert.equal(setClockRes.status, 200);

    // Create order (message #1)
    const createRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-REM-1',
        customerName: 'Rohan Mehta',
        phone: '+919800000001',
        paymentMethod: 'COD',
        amountInr: 999,
        items: [{ title: 'Nasalux Strips', qty: 1, priceInr: 999 }],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      order: { id: string; attemptsCount: number; actionToken: string; phone: string };
      message: { id: string; deliveryStatus: string; readStatusText: string };
    };
    assert.equal(created.order.attemptsCount, 1);
    assert.equal(created.message.deliveryStatus, 'SENT');
    assert.equal(created.message.readStatusText, 'Read status unknown');

    // Advance +2h -> sends reminder #2 (2/3)
    const adv1Res = await fetch(`${baseUrl}/api/demo/clock/advance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hours: 2 }),
    });
    assert.equal(adv1Res.status, 200);
    const adv1 = (await adv1Res.json()) as {
      tickResult: { remindersSent: number; actions: Array<{ action: string }> };
    };
    assert.equal(adv1.tickResult.remindersSent, 1);
    assert.equal(adv1.tickResult.actions[0].action, 'REMINDER_2_SENT');

    // Advance +2h (4h total) -> sends final reminder #3 (3/3)
    const adv2Res = await fetch(`${baseUrl}/api/demo/clock/advance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hours: 2 }),
    });
    const adv2 = (await adv2Res.json()) as {
      tickResult: { remindersSent: number; actions: Array<{ action: string }> };
    };
    assert.equal(adv2.tickResult.remindersSent, 1);
    assert.equal(adv2.tickResult.actions[0].action, 'REMINDER_3_SENT');

    // The completed sequence must survive a restart.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    db = createDatabase(dbPath);
    const config = loadConfig({
      mode: 'demo',
      publicBaseUrl: 'http://127.0.0.1:3000',
      dbPath,
      publicDir,
      mailboxMode: 'local',
      ownerAlertEmail: 'owner@nasalux.store',
      hermes: {
        enabled: true,
        mode: 'http',
        endpoint: '',
        timeoutMs: 500,
        cliCommand: 'hermes',
      },
    });
    const restartedApp = createApp({ db, config });
    await new Promise<void>((resolve) => {
      server = restartedApp.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const clockAfterRestart = (await (await fetch(`${baseUrl}/api/demo/clock`)).json()) as {
      mode: string;
    };
    assert.equal(clockAfterRestart.mode, 'virtual');

    // No automatic hold, owner alert or email, even days later.
    const adv3Res = await fetch(`${baseUrl}/api/demo/clock/advance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hours: 72 }),
    });
    const adv3 = (await adv3Res.json()) as {
      tickResult: { holdsTriggered: number; alertsCreated: number; actions: Array<{ action: string }> };
    };
    assert.equal(adv3.tickResult.holdsTriggered, 0);
    assert.equal(adv3.tickResult.alertsCreated, 0);
    assert.deepEqual(adv3.tickResult.actions, []);

    // Verify order state & max 3 messages
    const detail = (await (
      await fetch(`${baseUrl}/api/orders/${created.order.id}`)
    ).json()) as {
      order: Record<string, unknown>;
      messages: Array<Record<string, unknown>>;
    };
    assert.equal(detail.order.confirmationStatus, 'AWAITING_CONFIRMATION');
    assert.equal(detail.order.nextReminderAt, null);
    assert.equal('dispatchStatus' in detail.order, false);
    assert.equal(detail.order.needsAction, 0);
    assert.equal(detail.order.remindersStopped, 1);
    assert.equal(detail.order.attemptsCount, 3);
    assert.equal(detail.messages.length, 3);

    // Extra ticks never send a 4th message
    const extraTick = (await (
      await fetch(`${baseUrl}/api/demo/scheduler/tick`, { method: 'POST' })
    ).json()) as { processedOrders: number };
    assert.equal(extraTick.processedOrders, 0);

    assert.equal((await (await fetch(`${baseUrl}/api/alerts?status=OPEN`)).json()).openCount, 0);
    assert.equal((await (await fetch(`${baseUrl}/api/mailbox`)).json()).emails.length, 0);
    assert.doesNotMatch(String(detail.messages[2].body), /on hold/i);

    // An explicit help request still alerts the owner, even after reminders have ended.
    const help = await fetch(`${baseUrl}/api/simulator/whatsapp/button`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({orderId:created.order.id, actionToken:created.order.actionToken,
        fromPhone:created.order.phone, buttonId:'help'}),
    });
    assert.equal(help.status,200);
    // Check alert & mailbox email contents + JSON file on disk
    const alertsData = (await (await fetch(`${baseUrl}/api/alerts?status=OPEN`)).json()) as {
      alerts: Array<{
        id: string;
        orderId: string;
        orderLink: string;
        attemptsLabel: string;
        lastDeliveryStatus: string;
      }>;
      openCount: number;
    };
    assert.equal(alertsData.openCount, 1);
    assert.equal(alertsData.alerts[0].orderLink, `http://127.0.0.1:3000/?orderId=${created.order.id}`);
    assert.equal(alertsData.alerts[0].attemptsLabel, '3/3');
    assert.equal(alertsData.alerts[0].lastDeliveryStatus, 'SENT — Read status unknown');

    const mailboxData = (await (await fetch(`${baseUrl}/api/mailbox`)).json()) as {
      emails: Array<{ subject: string; bodyText: string; filePath: string }>;
    };
    assert.equal(mailboxData.emails.length, 1);
    assert.match(mailboxData.emails[0].bodyText, /3\/3/);
    assert.match(mailboxData.emails[0].bodyText, /SENT — Read status unknown/);
    assert.match(mailboxData.emails[0].bodyText, new RegExp(created.order.id));
    assert.ok(fs.existsSync(mailboxData.emails[0].filePath));

    // Resolve alert
    const resolveRes = await fetch(`${baseUrl}/api/alerts/${alertsData.alerts[0].id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'Called customer manually' }),
    });
    assert.equal(resolveRes.status, 200);
    const alertsAfter = (await (await fetch(`${baseUrl}/api/alerts?status=OPEN`)).json()) as {
      openCount: number;
    };
    assert.equal(alertsAfter.openCount, 0);

    // Clear mailbox
    await fetch(`${baseUrl}/api/mailbox`, { method: 'DELETE' });
    await fetch(`${baseUrl}/api/demo/clock/reset`, { method: 'POST' });
  });

  it('never bursts multiple overdue reminders on a large clock jump and rechecks order state', async () => {
    const createRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-JUMP-1',
        customerName: 'Kavita Rao',
        phone: '+919800000002',
        paymentMethod: 'PREPAID',
        amountInr: 1200,
        items: [{ title: 'Nasalux Kit', qty: 1, priceInr: 1200 }],
      }),
    });
    const created = (await createRes.json()) as {
      order: { id: string; actionToken: string; phone: string };
    };

    // Large +48h jump -> sends AT MOST ONE reminder (attempt 2/3), schedules #3 forward from now
    const jumpRes = await fetch(`${baseUrl}/api/demo/clock/advance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hours: 48 }),
    });
    const jump = (await jumpRes.json()) as {
      tickResult: { remindersSent: number; holdsTriggered: number; actions: Array<{ action: string }> };
    };
    assert.equal(jump.tickResult.remindersSent, 1);
    assert.equal(jump.tickResult.holdsTriggered, 0);
    assert.equal(jump.tickResult.actions[0].action, 'REMINDER_2_SENT');

    // Immediate extra tick must NOT send reminder #3 yet
    const immediateTick = (await (
      await fetch(`${baseUrl}/api/demo/scheduler/tick`, { method: 'POST' })
    ).json()) as { processedOrders: number };
    assert.equal(immediateTick.processedOrders, 0);

    // Customer confirms via button; advancing +24h later must NOT send reminder #3
    await fetch(`${baseUrl}/api/simulator/whatsapp/button`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderId: created.order.id,
        buttonId: 'confirm',
        actionToken: created.order.actionToken,
        fromPhone: created.order.phone,
      }),
    });

    const advAfterConfirm = (await (
      await fetch(`${baseUrl}/api/demo/clock/advance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hours: 24 }),
      })
    ).json()) as { tickResult: { processedOrders: number } };
    assert.equal(advAfterConfirm.tickResult.processedOrders, 0);

    // Cancel confirmed order cleanly
    const cancelRes = await fetch(`${baseUrl}/api/orders/${created.order.id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Customer cancelled on phone' }),
    });
    assert.equal(cancelRes.status, 200);
    const detail = (await (await fetch(`${baseUrl}/api/orders/${created.order.id}`)).json()) as {
      order: Record<string, unknown>;
    };
    assert.equal(detail.order.confirmationStatus, 'CANCELLED');
    assert.equal(detail.order.remindersStopped, 1);
    assert.equal('dispatchStatus' in detail.order, false);
    assert.equal('handoffs' in detail, false);

    await fetch(`${baseUrl}/api/demo/clock/reset`, { method: 'POST' });
  });

  it('tracks delivery/read status, handles FAILED delivery, missing phone, and no opt-in', async () => {
    await fetch(`${baseUrl}/api/mailbox`, { method: 'DELETE' });

    // Missing phone -> ON_HOLD, 0 msgs, 1 alert + email
    const noPhoneRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-NOPHONE',
        customerName: 'No Phone User',
        phone: '',
        paymentMethod: 'COD',
        amountInr: 799,
        items: [{ title: 'Strips', qty: 1, priceInr: 799 }],
      }),
    });
    assert.equal(noPhoneRes.status, 201);
    const noPhone = (await noPhoneRes.json()) as {
      order: Record<string, unknown>;
      message: unknown;
      alert: Record<string, unknown>;
    };
    assert.equal(noPhone.order.confirmationStatus, 'ON_HOLD');
    assert.equal(noPhone.order.needsAction, 1);
    assert.equal(noPhone.order.remindersStopped, 1);
    assert.equal(noPhone.order.attemptsCount, 0);
    assert.equal(noPhone.message, null);
    assert.equal(noPhone.alert.attemptsLabel, '0/3');

    // No WhatsApp opt-in -> ON_HOLD, 0 msgs, 1 alert + email
    const noOptInRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-NOOPTIN',
        customerName: 'No OptIn User',
        phone: '+919800000003',
        paymentMethod: 'PREPAID',
        amountInr: 599,
        items: [{ title: 'Strips', qty: 1, priceInr: 599 }],
        whatsappOptIn: false,
      }),
    });
    assert.equal(noOptInRes.status, 201);
    const noOptIn = (await noOptInRes.json()) as {
      order: Record<string, unknown>;
      message: unknown;
    };
    assert.equal(noOptIn.order.confirmationStatus, 'ON_HOLD');
    assert.equal(noOptIn.order.whatsappOptIn, false);
    assert.equal(noOptIn.message, null);

    // Status updates: DELIVERED -> READ on one order, FAILED on another
    const ord1 = (await (
      await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          orderNumber: '#NLX-STAT-1',
          customerName: 'Status Read',
          phone: '+919800000004',
          paymentMethod: 'COD',
          amountInr: 799,
          items: [{ title: 'Strips', qty: 1, priceInr: 799 }],
        }),
      })
    ).json()) as { message: { id: string } };

    const deliveredRes = await fetch(`${baseUrl}/api/simulator/whatsapp/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messageId: ord1.message.id, status: 'DELIVERED' }),
    });
    const delivered = (await deliveredRes.json()) as {
      message: { deliveryStatus: string; readStatusText: string };
    };
    assert.equal(delivered.message.deliveryStatus, 'DELIVERED');
    assert.equal(delivered.message.readStatusText, 'Read status unknown');

    const readRes = await fetch(`${baseUrl}/api/simulator/whatsapp/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messageId: ord1.message.id, status: 'READ' }),
    });
    const read = (await readRes.json()) as {
      message: { deliveryStatus: string; readStatusText: string; readAt: string };
    };
    assert.equal(read.message.deliveryStatus, 'READ');
    assert.equal(read.message.readStatusText, 'Read');
    assert.ok(read.message.readAt);

    // Delivery FAILED pauses reminders, sets ON_HOLD + needsAction=1, creates alert + email
    const ord2 = (await (
      await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          orderNumber: '#NLX-STAT-2',
          customerName: 'Status Fail',
          phone: '+919800000005',
          paymentMethod: 'COD',
          amountInr: 799,
          items: [{ title: 'Strips', qty: 1, priceInr: 799 }],
        }),
      })
    ).json()) as { message: { id: string } };

    const failRes = await fetch(`${baseUrl}/api/simulator/whatsapp/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messageId: ord2.message.id,
        status: 'FAILED',
        failureReason: 'Number not on WhatsApp',
      }),
    });
    const failed = (await failRes.json()) as {
      order: Record<string, unknown>;
      alert: { lastDeliveryStatus: string; attemptsLabel: string };
    };
    assert.equal(failed.order.confirmationStatus, 'ON_HOLD');
    assert.equal(failed.order.needsAction, 1);
    assert.equal(failed.order.remindersStopped, 1);
    assert.equal(failed.alert.attemptsLabel, '1/3');
    assert.equal(failed.alert.lastDeliveryStatus, 'FAILED (Number not on WhatsApp)');
  });

  it('handles free-text replies (never auto-confirms), opt-out keywords, and ambiguous multi-order replies', async () => {
    // 1. Free-text reply "haan, par address change karna hai" -> ON_HOLD, never auto-confirm
    const freeOrd = (await (
      await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          orderNumber: '#NLX-TXT-1',
          customerName: 'Free Text User',
          phone: '+919800000010',
          paymentMethod: 'COD',
          amountInr: 999,
          items: [{ title: 'Strips', qty: 1, priceInr: 999 }],
        }),
      })
    ).json()) as { order: { id: string } };

    const freeReply = (await (
      await fetch(`${baseUrl}/api/simulator/whatsapp/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fromPhone: '+919800000010',
          text: 'haan, par address change karna hai',
        }),
      })
    ).json()) as { outcome: string; order: Record<string, unknown> };
    assert.equal(freeReply.outcome, 'ON_HOLD_FREE_TEXT');
    assert.equal(freeReply.order.id, freeOrd.order.id);
    assert.equal(freeReply.order.confirmationStatus, 'ON_HOLD');
    assert.equal('dispatchStatus' in freeReply.order, false);
    assert.equal(freeReply.order.remindersStopped, 1);
    assert.equal(freeReply.order.needsAction, 1);

    // 2. Opt-out reply "band karo" -> OPTED_OUT
    await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-OPT-1',
        customerName: 'Opt Out User',
        phone: '+919800000011',
        paymentMethod: 'COD',
        amountInr: 899,
        items: [{ title: 'Strips', qty: 1, priceInr: 899 }],
      }),
    });

    const optReply = (await (
      await fetch(`${baseUrl}/api/simulator/whatsapp/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fromPhone: '+919800000011',
          text: 'Please band karo messages',
        }),
      })
    ).json()) as { outcome: string; order: Record<string, unknown> };
    assert.equal(optReply.outcome, 'OPTED_OUT');
    assert.equal(optReply.order.confirmationStatus, 'OPTED_OUT');
    assert.equal(optReply.order.remindersStopped, 1);
    assert.equal(optReply.order.needsAction, 1);
    assert.equal('dispatchStatus' in optReply.order, false);

    // 3. An unquoted reply stays in the inbox until assigned to one same-phone order.
    await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-MULTI-1',
        customerName: 'Multi Order User',
        phone: '+919800000012',
        paymentMethod: 'PREPAID',
        amountInr: 799,
        items: [{ title: 'Strips', qty: 1, priceInr: 799 }],
      }),
    });
    await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-MULTI-2',
        customerName: 'Multi Order User',
        phone: '+919800000012',
        paymentMethod: 'COD',
        amountInr: 1299,
        items: [{ title: 'Kit', qty: 1, priceInr: 1299 }],
      }),
    });

    const ambigReply = (await (
      await fetch(`${baseUrl}/api/simulator/whatsapp/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fromPhone: '+919800000012',
          text: 'cancel please',
        }),
      })
    ).json()) as {
      matched: boolean;
      ambiguous: boolean;
      outcome: string;
      orders: Array<Record<string, unknown>>;
    };
    assert.equal(ambigReply.matched, false);
    assert.equal(ambigReply.ambiguous, true);
    assert.equal(ambigReply.outcome, 'AMBIGUOUS_MULTI_ORDER');
    assert.deepEqual(ambigReply.orders, []);
    const inbox = async () => (await (await fetch(baseUrl+'/api/whatsapp-inbox')).json()).items;
    const items = await inbox();
    assert.equal(items.length, 1);
    const [item] = items;
    assert.equal(item.body, 'cancel please');
    assert.equal(item.orders.length, 2);
    const [chosen, other] = item.orders;
    const detail = async (id:string) => (await fetch(baseUrl+'/api/orders/'+id)).json();
    for (const {id} of item.orders) {
      const record = await detail(id);
      assert.equal(record.order.needsAction, 0);
      assert.equal(record.order.remindersStopped, 0);
      assert.equal(record.messages.filter((m:any)=>m.direction==='INBOUND').length,0);
    }
    const assign = (orderId:string) => fetch(baseUrl+'/api/whatsapp-inbox/'+item.id+'/assign', {
      method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({orderId}),
    });
    const foreign = db.prepare('SELECT id FROM orders WHERE phone<>? LIMIT 1').get(item.phone);
    assert.ok(foreign);
    assert.equal((await assign(String(foreign.id))).status,403);
    assert.equal((await inbox()).length,1);
    assert.equal((await assign(chosen.id)).status,200);
    assert.equal((await assign(other.id)).status,409);
    assert.deepEqual(await inbox(),[]);
    const assigned = await detail(chosen.id);
    assert.equal(assigned.order.confirmationStatus,'ON_HOLD');
    assert.equal(assigned.order.needsAction,1);
    assert.equal(assigned.order.remindersStopped,1);
    assert.equal(assigned.messages.filter((m:any)=>m.body==='cancel please').length,1);
    assert.equal((await detail(other.id)).order.remindersStopped,0);
    assert.equal((await detail(other.id)).messages.filter((m:any)=>m.direction==='INBOUND').length,0);
  });
});
