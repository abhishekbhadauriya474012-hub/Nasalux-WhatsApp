import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createApp } from '../src/app.ts';
import { advanceClock } from '../src/clockService.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';
import { cloudflareInbox } from '../src/integrations/cloudflareQueue.js';
import { getPerfDiagnostics, getRealtimeHub } from '../src/realtime.ts';
import { createOrder, getOrderDetail } from '../src/orderService.ts';
import { NASALUX_SENDER_ID, stagingServices } from '../src/staging.ts';

interface SseEvent {
  id: number | null;
  event: string;
  data: unknown;
}

class SseReader {
  private buffer = '';
  private controller = new AbortController();
  private events: SseEvent[] = [];
  private waiters: Array<() => void> = [];
  private done = false;
  readonly status: number;

  private constructor(status: number, body: ReadableStream<Uint8Array> | null, controller: AbortController) {
    this.status = status;
    this.controller = controller;
    if (body) {
      void this.pump(body);
    }
  }

  static async connect(url: string, headers: Record<string, string> = {}): Promise<SseReader> {
    const controller = new AbortController();
    const res = await fetch(url, { headers, signal: controller.signal });
    return new SseReader(res.status, res.body, controller);
  }

  private async pump(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        this.drainChunks();
      }
    } catch {
      // aborted or closed
    } finally {
      this.done = true;
      this.notify();
    }
  }

  private drainChunks(): void {
    while (true) {
      const idx = this.buffer.indexOf('\n\n');
      if (idx < 0) break;
      const raw = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      if (!raw.trim() || raw.startsWith(':')) continue;

      let id: number | null = null;
      let event = 'message';
      const dataLines: string[] = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith('id:')) {
          const parsed = Number(line.slice(3).trim());
          if (Number.isFinite(parsed)) id = parsed;
        } else if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }
      let data: unknown = dataLines.join('\n');
      try {
        data = JSON.parse(String(data));
      } catch {
        // leave raw string
      }
      this.events.push({ id, event, data });
      this.notify();
    }
  }

  private notify(): void {
    const list = this.waiters.splice(0);
    for (const w of list) w();
  }

  async waitForEvent(predicate: (evt: SseEvent) => boolean, timeoutMs = 3000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const match = this.events.find(predicate);
      if (match) return match;
      if (this.done || Date.now() >= deadline) {
        throw new Error(`Timed out waiting for SSE event. Seen: ${JSON.stringify(this.events.map((e) => e.event))}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(10, deadline - Date.now()));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async waitForClose(timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.done && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(this.done, true, 'Expected SSE stream to close');
  }

  allEvents(): SseEvent[] {
    return [...this.events];
  }

  close(): void {
    this.controller.abort();
  }
}

function signMeta(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

function makeConfig(dbPath: string, opts: { authEnabled?: boolean; phone?: string } = {}) {
  const phone = opts.phone ?? '+919999991234';
  return loadConfig({
    mode: 'live',
    stagingRecipient: phone,
    dbPath,
    dashboardAuth: {
      enabled: opts.authEnabled ?? true,
      adminPassword: 'perf-test-password',
      sessionSecret: 'perf-test-session-secret-0123456789abcdef',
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
    mailboxMode: 'local',
    hermes: { enabled: false, mode: 'auto', endpoint: '', timeoutMs: 5000, cliCommand: '' },
  });
}

describe('Performance, SSE Realtime & Queue Reliability Regression Suite', () => {
  it('delivers real-time SSE events across multiple tabs, supports Last-Event-ID replay/resync, auth guard, and closeAll()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-perf-sse-'));
    const dbPath = path.join(tmpDir, 'orders.db');
    const config = makeConfig(dbPath, { authEnabled: true });
    const db = createDatabase(dbPath);
    const hub = getRealtimeHub(db);
    const app = createApp({ db, config });
    const server = app.listen(0, '127.0.0.1');

    try {
      await new Promise<void>((r) => server.once('listening', r));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      // 12. Auth protection: 401 on /api/events and /api/diagnostics/perf when unauthenticated
      assert.equal((await fetch(`${baseUrl}/api/events`)).status, 401);
      assert.equal((await fetch(`${baseUrl}/api/diagnostics/perf`)).status, 401);

      // Login for session cookie
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'perf-test-password' }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];
      assert.ok(cookie);

      // 17. Multiple dashboard tabs (2 concurrent SSE clients)
      const tab1 = await SseReader.connect(`${baseUrl}/api/events`, { Cookie: cookie });
      const tab2 = await SseReader.connect(`${baseUrl}/api/events`, { Cookie: cookie });
      assert.equal(tab1.status, 200);
      assert.equal(tab2.status, 200);

      await tab1.waitForEvent((e) => e.event === 'connected');
      await tab2.waitForEvent((e) => e.event === 'connected');
      assert.equal(hub.connectedClients, 2);

      // 1. Real-time updates on order creation + WhatsApp status + inbox
      const t0 = performance.now();
      const createdRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          orderNumber: 'SSE-101',
          customerName: 'Realtime Tester',
          phone: '+919999991234',
          paymentMethod: 'COD',
          amountInr: 499,
          items: [{ title: 'Nasalux Strips', qty: 1, priceInr: 499 }],
        }),
      });
      assert.equal(createdRes.status, 201);
      const created = (await createdRes.json()) as {
        order: { id: string; actionToken: string };
        message: { id: string };
      };

      const [t1Order, t2Order, t1Msg, t2Msg] = await Promise.all([
        tab1.waitForEvent((e) => e.event === 'order.updated'),
        tab2.waitForEvent((e) => e.event === 'order.updated'),
        tab1.waitForEvent((e) => e.event === 'message.created'),
        tab2.waitForEvent((e) => e.event === 'message.created'),
      ]);
      const sseElapsedMs = performance.now() - t0;
      assert.ok(sseElapsedMs < 500, `Expected SSE delivery <500ms, got ${sseElapsedMs}ms`);
      assert.equal(t1Order.id, t2Order.id);
      assert.equal(t1Msg.id, t2Msg.id);

      // Status update + inbound ambiguous inbox event
      await fetch(`${baseUrl}/api/simulator/whatsapp/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ messageId: created.message.id, status: 'DELIVERED' }),
      });
      await tab1.waitForEvent(
        (e) =>
          e.event === 'message.status' &&
          (e.data as { message?: { deliveryStatus?: string } })?.message?.deliveryStatus === 'DELIVERED',
      );
      await tab2.waitForEvent(
        (e) =>
          e.event === 'message.status' &&
          (e.data as { message?: { deliveryStatus?: string } })?.message?.deliveryStatus === 'DELIVERED',
      );

      // 15. Removed dispatch endpoints return 404 and OrderRecord omits dispatch fields
      assert.equal('dispatchStatus' in created.order, false);
      assert.equal('carrier' in created.order, false);
      assert.equal('trackingNumber' in created.order, false);
      assert.equal('shippedAt' in created.order, false);
      assert.equal('nasaluxHoldIds' in created.order, false);
      assert.equal(
        (
          await fetch(`${baseUrl}/api/orders/${created.order.id}/dispatch-handoff`, {
            method: 'POST',
            headers: { Cookie: cookie },
          })
        ).status,
        404,
      );
      assert.equal(
        (
          await fetch(`${baseUrl}/api/orders/${created.order.id}/simulate-shipment`, {
            method: 'POST',
            headers: { Cookie: cookie },
          })
        ).status,
        404,
      );

      // 2. Dashboard reconnection: Last-Event-ID replay & resync on buffer overflow
      const replayFromId = t1Order.id ?? 0;
      const reconnected = await SseReader.connect(`${baseUrl}/api/events`, {
        Cookie: cookie,
        'Last-Event-ID': String(replayFromId),
      });
      await reconnected.waitForEvent((e) => e.event === 'connected');
      await reconnected.waitForEvent((e) => e.event === 'message.status');
      reconnected.close();

      // Overflow the 250-event ring buffer and verify `resync` event
      for (let i = 0; i < 260; i += 1) {
        hub.emit('inbox.updated', { pendingCount: i });
      }
      const resyncReader = await SseReader.connect(`${baseUrl}/api/events?sinceId=1`, {
        Cookie: cookie,
      });
      await resyncReader.waitForEvent((e) => e.event === 'resync');
      resyncReader.close();

      // Verify diagnostics endpoint without PII/secrets
      const diagRes = await fetch(`${baseUrl}/api/diagnostics/perf`, { headers: { Cookie: cookie } });
      assert.equal(diagRes.status, 200);
      const diagText = await diagRes.text();
      assert.equal(diagText.includes('perf-test-password'), false);
      assert.equal(diagText.includes('9999991234'), false);
      const diag = JSON.parse(diagText) as ReturnType<typeof getPerfDiagnostics>;
      assert.equal(diag.ok, true);
      assert.equal(diag.realtime.transport, 'sse');

      // 16. Resource cleanup: hub.closeAll() closes active SSE streams cleanly
      hub.closeAll();
      await Promise.all([tab1.waitForClose(), tab2.waitForClose()]);
      assert.equal(hub.connectedClients, 0);
    } finally {
      hub.closeAll();
      await new Promise<void>((r) => server.close(() => r()));
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('decouples flush from backlog_count > 0 (<2s receipt), stops extra empty pull, handles retries, ordering, and duplicate delivery', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-perf-cf-'));
    const dbPath = path.join(tmpDir, 'orders.db');
    const config = makeConfig(dbPath);
    let db = createDatabase(dbPath);
    const phone = '+919999991234';
    const settings = { CF_ACCOUNT_ID: '1'.repeat(32), CF_QUEUE_ID: '2'.repeat(32), CF_QUEUE_TOKEN: 'mock' };

    const rows: Array<{ body: string; lease_id: string; timestamp_ms: number }> = [];
    const acks: Array<{ acks: Array<{ lease_id: string }>; retries: Array<{ lease_id: string; delay_seconds: number }> }> = [];
    const sends: Array<{ template?: { name: string; components?: Array<{ parameters?: Array<{ payload?: string; text?: string }> }> } }> = [];
    let pullCalls = 0;
    let simulatedBacklog = 0;
    let failPullOnce = false;

    const cfTransport: typeof fetch = async (endpoint, init) => {
      const urlStr = String(endpoint);
      if (urlStr.endsWith('/pull')) {
        pullCalls += 1;
        if (failPullOnce) {
          failPullOnce = false;
          return new Response('CF temporary 503', { status: 503 });
        }
        return Response.json({
          success: true,
          result: { messages: rows.splice(0), message_backlog_count: simulatedBacklog },
        });
      }
      acks.push(JSON.parse(String(init?.body)));
      return Response.json({ success: true, result: {} });
    };

    const metaTransport: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as (typeof sends)[number];
      sends.push(body);
      return Response.json({ messages: [{ id: `wamid.sim.${sends.length}` }] });
    };

    try {
      const drain = cloudflareInbox(db, config, settings, cfTransport);
      const services = stagingServices(db, config, metaTransport, drain);

      // Create order + initial flush (1 pull call when empty, NOT 2!)
      const order = createOrder(
        db,
        {
          orderNumber: 'CF-DECOUPLE-1',
          customerName: 'Queue Tester',
          phone,
          paymentMethod: 'COD',
          amountInr: 499,
          items: [{ title: 'Nasalux Strips', qty: 1, priceInr: 499 }],
          whatsappOptIn: true,
        },
        config,
      ).order;

      // 5. Concurrent coalesced flush: multiple concurrent flush()/tick() calls send initial template ONCE only
      await Promise.all([services.flush(), services.flush(), services.tick()]);
      assert.equal(sends.length, 1);
      // 13. Single pull when empty (excessive polling prevention)
      assert.equal(pullCalls, 1);

      // Seal a customer confirmation button tap + duplicate replay via Cloudflare Worker edge
      const confirmPayload = sends[0].template?.components?.[1]?.parameters?.[0]?.payload;
      assert.ok(confirmPayload);
      const inboundBody = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: NASALUX_SENDER_ID },
                  messages: [{ from: phone.slice(1), id: 'wamid.in.cf1', timestamp: '1797200000', type: 'button', button: { payload: confirmPayload } }],
                },
              },
            ],
          },
        ],
      });
      const sig = signMeta(inboundBody, config.meta.appSecret);
      const workerMod = (await import(
        pathToFileURL(path.resolve(process.cwd(), 'deploy', 'whatsapp-edge', 'worker.mjs')).href
      )) as { default: { fetch: (req: Request, env: unknown) => Promise<Response> } };
      await workerMod.default.fetch(
        new Request('https://example.invalid/webhooks/whatsapp', {
          method: 'POST',
          body: inboundBody,
          headers: { 'x-hub-signature-256': sig },
        }),
        {
          META_APP_SECRET: config.meta.appSecret,
          META_WEBHOOK_VERIFY_TOKEN: config.meta.webhookVerifyToken,
          INCOMING: {
            send: async (sealed: string) => {
              // 3 & 6: Duplicate queue delivery + out-of-order timestamp_ms
              rows.push(
                { body: sealed, lease_id: 'lease-dup', timestamp_ms: 2000 },
                { body: sealed, lease_id: 'lease-first', timestamp_ms: 1000 },
              );
            },
          },
        },
      );

      // 4 & 10. Simulate transient CF network outage first -> hub records error, 0 lost messages
      failPullOnce = true;
      await assert.rejects(() => services.tick(), /HTTP 503/);
      const hub = getRealtimeHub(db);
      assert.equal(hub.queue.consecutiveErrors, 1);
      assert.equal(hub.queue.health, 'degraded');

      // 7. Critical regression: EVEN with message_backlog_count > 0, confirmation receipt flushes immediately (<2s)!
      simulatedBacklog = 3;
      pullCalls = 0;
      const receiptStart = performance.now();
      await services.tick();
      const receiptElapsedMs = performance.now() - receiptStart;

      assert.ok(receiptElapsedMs < 2000, `Receipt send took ${receiptElapsedMs}ms (expected <2000ms)`);
      assert.equal(hub.queue.consecutiveErrors, 0);
      assert.equal(hub.queue.health, 'healthy');
      assert.equal(sends.length, 2, 'Confirmation receipt must send in the same tick even when backlogCount > 0');
      assert.deepEqual(
        sends.map((s) => s.template?.name),
        ['nasalux_cod_order_confirm', 'nasalux_cod_order_confirmed'],
      );
      // 13. When backlogCount=0 and rows<25, only 1 pull is made (let's verify with simulatedBacklog=0)
      simulatedBacklog = 0;
      pullCalls = 0;
      await services.tick();
      assert.equal(pullCalls, 1, 'Must not make wasted extra /pull when queue empty');

      // 14. Reminder cancellation after confirmation
      const orderAfter = getOrderDetail(db, order.id).order;
      assert.equal(orderAfter.confirmationStatus, 'CUSTOMER_CONFIRMED');
      assert.equal(orderAfter.remindersStopped, 1);
      assert.equal(orderAfter.nextReminderAt, null);

      advanceClock(db, { hours: 10 });
      await services.tick();
      assert.equal(sends.length, 2, 'No reminders sent after confirmation');

      // Verify /staging Basic auth + localhost guard + /staging/events SSE (12)
      const ownerServer = services.owner.listen(0, '127.0.0.1');
      await new Promise<void>((r) => ownerServer.once('listening', r));
      const ownerBase = `http://127.0.0.1:${(ownerServer.address() as AddressInfo).port}`;
      try {
        assert.equal((await fetch(`${ownerBase}/staging`)).status, 401);
        assert.equal((await fetch(`${ownerBase}/staging/events`)).status, 401);
        const auth = 'Basic ' + Buffer.from('owner:perf-test-password').toString('base64');
        assert.equal((await fetch(`${ownerBase}/staging`, { headers: { Authorization: auth } })).status, 200);
        // Non-localhost Host header rejected (403) using raw node:http (fetch ignores forbidden Host header)
        const ownerPort = (ownerServer.address() as AddressInfo).port;
        const badHostStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port: ownerPort,
              path: '/staging',
              method: 'GET',
              headers: { Authorization: auth, Host: 'evil.example' },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on('error', reject);
          req.end();
        });
        assert.equal(badHostStatus, 403);
        // Cross-origin POST rejected (403)
        assert.equal(
          (
            await fetch(`${ownerBase}/staging/sample`, {
              method: 'POST',
              headers: { Authorization: auth, Origin: 'https://evil.example' },
            })
          ).status,
          403,
        );
        const stgSse = await SseReader.connect(`${ownerBase}/staging/events`, { Authorization: auth });
        assert.equal(stgSse.status, 200);
        await stgSse.waitForEvent((e) => e.event === 'connected');
        stgSse.close();
      } finally {
        services.close();
        await new Promise<void>((r) => ownerServer.close(() => r()));
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles failed Meta 4xx, ambiguous timeouts/crashes without auto-replay, and recovers across restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-perf-fail-'));
    const dbPath = path.join(tmpDir, 'orders.db');
    const config = makeConfig(dbPath);
    let db = createDatabase(dbPath);
    const phone = '+919999991234';

    let sendCalls = 0;
    let mode: '400_fail' | 'missing_id' | 'network_err' | 'ok' = '400_fail';
    const transport: typeof fetch = async () => {
      sendCalls += 1;
      if (mode === '400_fail') {
        return Response.json({ error: { code: 132001, message: 'Template error' } }, { status: 400 });
      }
      if (mode === 'missing_id') {
        return Response.json({ messages: [{}] }, { status: 200 });
      }
      if (mode === 'network_err') {
        throw new Error('ECONNRESET');
      }
      return Response.json({ messages: [{ id: `wamid.ok.${sendCalls}` }] });
    };

    try {
      const services = stagingServices(db, config, transport);

      // 8. Failed Meta 4xx -> ON_HOLD, FAILED, owner alert, never auto-replayed
      const ord400 = createOrder(
        db,
        {
          orderNumber: 'FAIL-400',
          customerName: 'Fail 400',
          phone,
          paymentMethod: 'COD',
          amountInr: 499,
          items: [{ title: 'Item', qty: 1, priceInr: 499 }],
          whatsappOptIn: true,
        },
        config,
      ).order;
      await services.tick();
      await services.tick();
      assert.equal(sendCalls, 1, 'Failed 400 send must NOT be replayed');
      const det400 = getOrderDetail(db, ord400.id);
      assert.equal(det400.order.confirmationStatus, 'ON_HOLD');
      assert.equal(det400.messages[0].deliveryStatus, 'FAILED');

      // 9a. Ambiguous 200 without message ID -> marked FAILED/review, never auto-replayed
      mode = 'missing_id';
      const ordMissingId = createOrder(
        db,
        {
          orderNumber: 'AMB-NOID',
          customerName: 'Ambiguous Missing ID',
          phone,
          paymentMethod: 'COD',
          amountInr: 499,
          items: [{ title: 'Item', qty: 1, priceInr: 499 }],
          whatsappOptIn: true,
        },
        config,
      ).order;
      await services.tick();
      await services.tick();
      assert.equal(sendCalls, 2);
      assert.equal(getOrderDetail(db, ordMissingId.id).messages[0].deliveryStatus, 'FAILED');

      // 9b. Network error -> marked FAILED/review, never auto-replayed
      mode = 'network_err';
      const ordNetErr = createOrder(
        db,
        {
          orderNumber: 'AMB-NET',
          customerName: 'Ambiguous Network',
          phone,
          paymentMethod: 'COD',
          amountInr: 499,
          items: [{ title: 'Item', qty: 1, priceInr: 499 }],
          whatsappOptIn: true,
        },
        config,
      ).order;
      await services.tick();
      await services.tick();
      assert.equal(sendCalls, 3);
      assert.equal(getOrderDetail(db, ordNetErr.id).messages[0].deliveryStatus, 'FAILED');

      // 11. Application restart recovery: simulate interrupted 'sending' claim before restart
      mode = 'ok';
      const ordCrash = createOrder(
        db,
        {
          orderNumber: 'CRASH-REC',
          customerName: 'Crash Recovery',
          phone,
          paymentMethod: 'COD',
          amountInr: 499,
          items: [{ title: 'Item', qty: 1, priceInr: 499 }],
          whatsappOptIn: true,
        },
        config,
      ).order;
      const crashMsgId = getOrderDetail(db, ordCrash.id).messages[0].id;
      db.prepare("INSERT INTO staging_claims (message_id, outcome) VALUES (?, 'sending')").run(crashMsgId);
      services.close();
      db.close();

      // Reopen DB & re-initialize stagingServices -> interrupted 'sending' becomes FAILED for review, never auto-replayed!
      db = createDatabase(dbPath);
      const restarted = stagingServices(db, config, transport);
      await restarted.tick();
      assert.equal(sendCalls, 3, 'Interrupted sending claim must NOT auto-replay on restart');
      const detCrash = getOrderDetail(db, ordCrash.id);
      assert.equal(detCrash.order.confirmationStatus, 'ON_HOLD');
      assert.equal(detCrash.messages[0].deliveryStatus, 'FAILED');
      assert.match(String(detCrash.messages[0].failureReason), /unknown/i);
      restarted.close();
    } finally {
      try { db.close(); } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
