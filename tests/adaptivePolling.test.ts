import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';
import { createOrder, getOrderDetail } from '../src/orderService.ts';
import {
  computeNextPollState,
  createStagingPoller,
  getOutboundQueueStats,
  hasPendingOutboundFlush,
} from '../src/outboundQueue.ts';
import { getPerfDiagnostics, getRealtimeHub } from '../src/realtime.ts';
import { NASALUX_SENDER_ID, stagingServices } from '../src/staging.ts';

function makeConfig(dbPath: string, opts: { authEnabled?: boolean } = {}) {
  return loadConfig({
    mode: 'live',
    stagingRecipient: '+919999991234',
    dbPath,
    dashboardAuth: {
      enabled: opts.authEnabled ?? true,
      adminPassword: 'test-password',
      sessionSecret: 'test-session-secret-0123456789abcdef',
    },
    meta: {
      accessToken: 'fixture-token',
      phoneNumberId: NASALUX_SENDER_ID,
      appSecret: 'fixture-secret',
      webhookVerifyToken: 'fixture-verify',
      apiVersion: 'v25.0',
      templateName: 'nasalux_cod_order_confirm',
      templateLanguage: 'en',
      confirmedTemplateName: 'nasalux_cod_order_confirmed',
    },
    hermes: { enabled: false, mode: 'auto', endpoint: '', timeoutMs: 5000, cliCommand: '' },
  });
}

function createSampleOrder(db: ReturnType<typeof createDatabase>, config: ReturnType<typeof makeConfig>, orderNumber: string) {
  return createOrder(
    db,
    {
      orderNumber,
      customerName: 'Adaptive Poller Tester',
      phone: '+919999991234',
      paymentMethod: 'COD',
      amountInr: 499,
      items: [{ title: 'Nasalux Strips', qty: 1, priceInr: 499 }],
      whatsappOptIn: true,
    },
    config,
  );
}

describe('Adaptive Polling & Outbound Eligibility Regression Suite', () => {
  it('excludes suppressed, claimed, and manual messages from pending flush detection and diagnostics', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-adaptive-excl-'));
    const dbPath = path.join(tmpDir, 'orders.db');
    let db = createDatabase(dbPath);
    const config = makeConfig(dbPath);

    try {
      // 1. Only suppressed message exists (order placed ON_HOLD before flush)
      const suppressedOrder = createSampleOrder(db, config, 'SUPP-ONLY-1');
      const suppressedMsgId = suppressedOrder.message!.id;
      db.prepare(`UPDATE orders SET confirmation_status = 'ON_HOLD', reminders_stopped = 1 WHERE id = ?`).run(
        suppressedOrder.order.id,
      );

      let metaCalls = 0;
      const services = stagingServices(db, config, async () => {
        metaCalls += 1;
        return Response.json({ messages: [{ id: `wamid.sim.${metaCalls}` }] });
      });
      await services.flush();
      assert.equal(metaCalls, 0);

      // Suppressed row stays QUEUED in messages for audit history, with outcome='suppressed' in staging_claims
      const claimRow = db.prepare('SELECT outcome FROM staging_claims WHERE message_id = ?').get(suppressedMsgId) as
        | { outcome: string }
        | undefined;
      const msgRow = db.prepare('SELECT delivery_status FROM messages WHERE id = ?').get(suppressedMsgId) as
        | { delivery_status: string }
        | undefined;
      assert.equal(claimRow?.outcome, 'suppressed');
      assert.equal(msgRow?.delivery_status, 'QUEUED');
      assert.equal(hasPendingOutboundFlush(db), false);

      let stats = getOutboundQueueStats(db);
      assert.equal(stats.pendingCount, 0);
      assert.equal(stats.suppressedCount, 1);
      assert.equal(stats.manualPendingCount, 0);
      assert.equal(stats.claimedQueuedCount, 0);

      let poll = computeNextPollState({
        db,
        useQueue: true,
        cycleErrors: 0,
        queueConsecutiveErrors: 0,
        backlogCount: 0,
        lastActiveMs: 0,
        nowMs: 20 * 60_000,
      });
      assert.equal(poll.activityMode, 'idle');
      assert.equal(poll.delayMs, 30_000);
      assert.equal(poll.hasActionablePending, false);

      // 2. Only previously claimed messages exist (sending / accepted / review still QUEUED)
      const claimedA = createSampleOrder(db, config, 'CLAIMED-A');
      const claimedB = createSampleOrder(db, config, 'CLAIMED-B');
      const claimedC = createSampleOrder(db, config, 'CLAIMED-C');
      db.prepare(`INSERT INTO staging_claims (message_id, outcome) VALUES (?, 'sending')`).run(claimedA.message!.id);
      db.prepare(`INSERT INTO staging_claims (message_id, outcome) VALUES (?, 'accepted')`).run(claimedB.message!.id);
      db.prepare(`INSERT INTO staging_claims (message_id, outcome) VALUES (?, 'review')`).run(claimedC.message!.id);

      assert.equal(hasPendingOutboundFlush(db), false);
      stats = getOutboundQueueStats(db);
      assert.equal(stats.pendingCount, 0);
      assert.equal(stats.suppressedCount, 1);
      assert.equal(stats.claimedQueuedCount, 3);

      // 3. Only manual owner reply exists (delivery_status='QUEUED', template_name='owner_manual_reply')
      db.prepare(
        `INSERT INTO messages (id, order_id, direction, channel, template_name, body, delivery_status, created_at)
         VALUES ('msg_manual_only', ?, 'OUTBOUND', 'WHATSAPP', 'owner_manual_reply', 'Manual note', 'QUEUED', ?)`,
      ).run(suppressedOrder.order.id, new Date().toISOString());

      assert.equal(hasPendingOutboundFlush(db), false);
      stats = getOutboundQueueStats(db);
      assert.equal(stats.pendingCount, 0);
      assert.equal(stats.manualPendingCount, 1);

      poll = computeNextPollState({
        db,
        useQueue: true,
        cycleErrors: 0,
        queueConsecutiveErrors: 0,
        backlogCount: 0,
        lastActiveMs: 0,
        nowMs: 70 * 60_000,
      });
      assert.equal(poll.activityMode, 'idle');
      assert.equal(poll.delayMs, 60_000);

      // 4 & 5. Legitimate queued outbound message + mixed suppressed/manual/claimed messages
      const legitOrder = createSampleOrder(db, config, 'LEGIT-MIX-1');
      assert.equal(hasPendingOutboundFlush(db), true);
      stats = getOutboundQueueStats(db);
      assert.equal(stats.pendingCount, 1);
      assert.equal(stats.suppressedCount, 1);
      assert.equal(stats.manualPendingCount, 1);
      assert.equal(stats.claimedQueuedCount, 3);

      poll = computeNextPollState({
        db,
        useQueue: true,
        cycleErrors: 0,
        queueConsecutiveErrors: 0,
        backlogCount: 0,
        lastActiveMs: 0,
        nowMs: 70 * 60_000,
      });
      assert.equal(poll.activityMode, 'active');
      assert.equal(poll.delayMs, 2000);
      assert.equal(poll.hasActionablePending, true);

      // Flush sends ONLY the legitimate order message, leaving suppressed/manual/claimed untouched
      await services.flush();
      assert.equal(metaCalls, 1);
      assert.equal(getOrderDetail(db, legitOrder.order.id).messages[0].deliveryStatus, 'SENT');
      assert.equal(hasPendingOutboundFlush(db), false);

      // 12. Verify diagnostic counters via authenticated HTTP GET /api/diagnostics/perf
      // First after createApp() startup recovery (recoverOwnerReplies marks stale manual QUEUED as FAILED):
      const app = createApp({ db, config });
      const server = app.listen(0, '127.0.0.1');
      await new Promise<void>((r) => server.once('listening', r));
      try {
        const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: 'test-password' }),
        });
        assert.equal(loginRes.status, 200);
        const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
        assert.ok(cookie);

        // Post-recovery: stale manual reply moved to FAILED; suppressed remains suppressed
        const diagAfterBoot = (await (
          await fetch(`${baseUrl}/api/diagnostics/perf`, { headers: { Cookie: cookie } })
        ).json()) as ReturnType<typeof getPerfDiagnostics>;
        assert.equal(diagAfterBoot.messages.pendingCount, 0);
        assert.equal(diagAfterBoot.messages.suppressedCount, 1);
        assert.equal(diagAfterBoot.messages.manualPendingCount, 0);
        assert.equal(diagAfterBoot.messages.claimedQueuedCount, 3);
        assert.equal(diagAfterBoot.messages.failedCount, 1);

        // Insert a live in-flight manual reply while running -> counted in manualPendingCount, NOT pendingCount
        db.prepare(
          `INSERT INTO messages (id, order_id, direction, channel, template_name, body, delivery_status, created_at)
           VALUES ('msg_manual_inflight', ?, 'OUTBOUND', 'WHATSAPP', 'owner_manual_reply', 'Inflight note', 'QUEUED', ?)`,
        ).run(suppressedOrder.order.id, new Date().toISOString());
        assert.equal(hasPendingOutboundFlush(db), false);

        const diagLive = (await (
          await fetch(`${baseUrl}/api/diagnostics/perf`, { headers: { Cookie: cookie } })
        ).json()) as ReturnType<typeof getPerfDiagnostics>;
        assert.equal(diagLive.messages.pendingCount, 0);
        assert.equal(diagLive.messages.suppressedCount, 1);
        assert.equal(diagLive.messages.manualPendingCount, 1);
        assert.equal(diagLive.messages.claimedQueuedCount, 3);
        assert.equal(diagLive.messages.failedCount, 1);
      } finally {
        getRealtimeHub(db).closeAll();
        await new Promise<void>((r) => server.close(() => r()));
      }

      // 10. Restart does not resend suppressed messages (and converts interrupted 'sending' claim to review/FAILED)
      services.close();
      db.close();
      db = createDatabase(dbPath);
      const restarted = stagingServices(db, config, async () => {
        metaCalls += 1;
        return Response.json({ messages: [{ id: `wamid.sim.${metaCalls}` }] });
      });
      await restarted.tick();
      assert.equal(metaCalls, 1, 'Restart must not resend suppressed or claimed messages');
      const restartedClaim = db
        .prepare('SELECT outcome FROM staging_claims WHERE message_id = ?')
        .get(suppressedMsgId) as { outcome: string };
      assert.equal(restartedClaim.outcome, 'suppressed');
      const restartedMsg = db
        .prepare('SELECT delivery_status FROM messages WHERE id = ?')
        .get(suppressedMsgId) as { delivery_status: string };
      assert.equal(restartedMsg.delivery_status, 'QUEUED');
      assert.equal(hasPendingOutboundFlush(db), false);
      restarted.close();
    } finally {
      try {
        db.close();
      } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('transitions active -> warm -> idle -> active with fake timers, handles backlog, error backoff, and duplicate confirmations', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-adaptive-timer-'));
    const dbPath = path.join(tmpDir, 'orders.db');
    const db = createDatabase(dbPath);
    const config = makeConfig(dbPath);
    const hub = getRealtimeHub(db);

    t.mock.timers.enable({ apis: ['setTimeout'] });
    let virtualNow = 1_700_000_000_000;
    let tickMode: 'ok' | 'fail' = 'ok';
    let tickCount = 0;
    let flushCount = 0;

    try {
      // Seed only a suppressed message so the poller must NOT stay stuck in active
      const suppressed = createSampleOrder(db, config, 'TIMER-SUPP-1');
      db.prepare(`INSERT INTO staging_claims (message_id, outcome) VALUES (?, 'suppressed')`).run(
        suppressed.message!.id,
      );

      const poller = createStagingPoller({
        db,
        hub,
        useQueue: true,
        now: () => virtualNow,
        tick: async () => {
          tickCount += 1;
          if (tickMode === 'fail') throw new Error('Simulated CF outage');
        },
        flush: async () => {
          flushCount += 1;
        },
      });

      // 6. Active (2s) -> Warm (5s at 3m) -> Idle (30s at 15m, 60s at 60m)
      poller.scheduleNext();
      assert.equal(hub.queue.activityMode, 'active');
      assert.equal(hub.queue.currentIntervalMs, 2000);

      virtualNow += 3 * 60_000 + 1;
      poller.scheduleNext();
      assert.equal(hub.queue.activityMode, 'warm');
      assert.equal(hub.queue.currentIntervalMs, 5000);

      virtualNow += 12 * 60_000; // 15m+
      poller.scheduleNext();
      assert.equal(hub.queue.activityMode, 'idle');
      assert.equal(hub.queue.currentIntervalMs, 30_000);

      virtualNow += 45 * 60_000; // 60m+
      poller.scheduleNext();
      assert.equal(hub.queue.activityMode, 'idle');
      assert.equal(hub.queue.currentIntervalMs, 60_000);

      // Direct mode idle interval check (15s)
      const directIdle = computeNextPollState({
        db,
        useQueue: false,
        cycleErrors: 0,
        queueConsecutiveErrors: 0,
        backlogCount: 0,
        lastActiveMs: 0,
        nowMs: virtualNow,
      });
      assert.equal(directIdle.activityMode, 'idle');
      assert.equal(directIdle.delayMs, 15_000);

      // 7. New activity restores active polling (2s) and advances fake timer triggers cycle()
      hub.markActivity();
      assert.equal(hub.queue.activityMode, 'active');
      assert.equal(hub.queue.currentIntervalMs, 2000);
      const beforeTicks = tickCount;
      t.mock.timers.tick(2000);
      await Promise.resolve();
      assert.equal(tickCount, beforeTicks + 1);

      // 8. Cloudflare backlog keeps fast 2s polling even when idleMs > 60m
      virtualNow += 90 * 60_000;
      hub.queue.backlogCount = 2;
      poller.scheduleNext();
      assert.equal(hub.queue.activityMode, 'active');
      assert.equal(hub.queue.currentIntervalMs, 2000);
      hub.queue.backlogCount = 0;

      // 9. Queue errors trigger exponential backoff (5s -> 10s -> 20s -> 40s -> 60s) and recover on success
      tickMode = 'fail';
      await poller.cycle();
      assert.equal(hub.queue.activityMode, 'backoff');
      assert.equal(hub.queue.currentIntervalMs, 5000);

      await poller.cycle();
      assert.equal(hub.queue.currentIntervalMs, 10_000);

      await poller.cycle();
      assert.equal(hub.queue.currentIntervalMs, 20_000);

      await poller.cycle();
      assert.equal(hub.queue.currentIntervalMs, 40_000);

      await poller.cycle();
      assert.equal(hub.queue.currentIntervalMs, 60_000);

      tickMode = 'ok';
      await poller.cycle();
      // Since 90m elapsed with no backlog or actionable messages, recovery returns to idle (60s), not stuck active!
      assert.equal(hub.queue.activityMode, 'idle');
      assert.equal(hub.queue.currentIntervalMs, 60_000);

      // With fresh activity + error -> recovery returns to active (2s)
      hub.markActivity();
      tickMode = 'fail';
      await poller.cycle();
      assert.equal(hub.queue.activityMode, 'backoff');
      tickMode = 'ok';
      await poller.cycle();
      assert.equal(hub.queue.activityMode, 'active');
      assert.equal(hub.queue.currentIntervalMs, 2000);

      // requestFlush wakes flush() immediately
      const beforeFlush = flushCount;
      hub.requestFlush();
      assert.equal(flushCount, beforeFlush + 1);

      poller.stop();
    } finally {
      t.mock.timers.reset();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents duplicate confirmation receipts on duplicate webhook taps while keeping polling idle afterward', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-adaptive-dup-'));
    const dbPath = path.join(tmpDir, 'orders.db');
    const db = createDatabase(dbPath);
    const config = makeConfig(dbPath);

    const sends: Array<{ template?: { name: string; components?: Array<{ parameters?: Array<{ payload?: string }> }> } }> = [];
    const transport: typeof fetch = async (_url, init) => {
      const payload = JSON.parse(String(init?.body)) as (typeof sends)[number];
      sends.push(payload);
      return Response.json({ messages: [{ id: `wamid.dup.${sends.length}` }] });
    };

    try {
      const services = stagingServices(db, config, transport);
      const created = createSampleOrder(db, config, 'DUP-CONF-1');
      await services.tick();
      assert.equal(sends.length, 1);

      const confirmPayload = sends[0].template?.components?.[1]?.parameters?.[0]?.payload;
      assert.ok(confirmPayload);

      const webhookBody = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: NASALUX_SENDER_ID },
                  messages: [
                    {
                      from: '919999991234',
                      id: 'wamid.inbound.dup1',
                      timestamp: '1797200100',
                      type: 'button',
                      button: { payload: confirmPayload },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
      const sig = `sha256=${createHmac('sha256', config.meta.appSecret).update(webhookBody, 'utf8').digest('hex')}`;

      let callbackServer: ReturnType<typeof services.callback.listen> | undefined;
      const port = await new Promise<number>((resolve) => {
        const srv = services.callback.listen(0, '127.0.0.1', () => {
          resolve((srv.address() as AddressInfo).port);
        });
        callbackServer = srv;
      });

      try {
        // Send duplicate confirmation webhooks
        const r1 = await fetch(`http://127.0.0.1:${port}/webhooks/whatsapp`, {
          method: 'POST',
          body: webhookBody,
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig },
        });
        const r2 = await fetch(`http://127.0.0.1:${port}/webhooks/whatsapp`, {
          method: 'POST',
          body: webhookBody,
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig },
        });
        assert.equal(r1.status, 200);
        assert.equal(r2.status, 200);
      } finally {
        if (callbackServer) await new Promise<void>((r) => callbackServer!.close(() => r()));
      }

      await services.tick();
      await services.tick();
      assert.equal(sends.length, 2, 'Duplicate confirmation must send exactly 1 confirmation receipt');
      assert.deepEqual(
        sends.map((s) => s.template?.name),
        ['nasalux_cod_order_confirm', 'nasalux_cod_order_confirmed'],
      );
      assert.equal(getOrderDetail(db, created.order.id).order.confirmationStatus, 'CUSTOMER_CONFIRMED');
      assert.equal(hasPendingOutboundFlush(db), false);
      assert.equal(getPerfDiagnostics(db).messages.pendingCount, 0);

      services.close();
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
