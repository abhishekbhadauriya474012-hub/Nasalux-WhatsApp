#!/usr/bin/env node
/**
 * Nasalux WhatsApp Latency, SSE & Cloudflare Queue Cost Benchmark
 *
 * Strictly isolated:
 * - Uses temporary SQLite DBs in os.tmpdir() (cleaned up on exit)
 * - Uses ephemeral 127.0.0.1 ports (port 0)
 * - Uses mocked Meta Cloud API & mocked Cloudflare Queue HTTP transports
 * - NEVER reads .env, settings.env, cloudflare.env, or data/staging/
 */

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import { createApp } from '../dist/src/app.js';
import { loadConfig } from '../dist/src/config.js';
import { createDatabase } from '../dist/src/db.js';
import { cloudflareInbox } from '../dist/src/integrations/cloudflareQueue.js';
import { createOrder, getOrderDetail, listOrders } from '../dist/src/orderService.js';
import { NASALUX_SENDER_ID, stagingServices } from '../dist/src/staging.js';
import worker from '../deploy/whatsapp-edge/worker.mjs';

const TEST_PHONE = '+919999991234';
const TEST_SECRET = 'benchmark-only-secret-not-live';
const TEST_VERIFY = 'benchmark-verify-token';
const TEST_PASS = 'benchmark-admin-pass';
const TEST_SESSION_SECRET = 'benchmark-session-secret';

// Official Cloudflare Workers & Queues published limits
const CF_FREE_OPS_PER_DAY = 10_000;
const CF_WORKER_FREE_REQS_PER_DAY = 100_000;
const CF_WORKER_FREE_CPU_MS = 10;
const CF_PAID_BASE_MONTHLY_USD = 5.0;
const CF_PAID_INCLUDED_OPS_PER_MONTH = 1_000_000;
const CF_PAID_RATE_PER_MILLION = 0.40;

const WEBHOOKS_PER_ORDER_LIFECYCLE = 7; // initial (sent/delivered/read) + confirm tap + receipt (sent/delivered/read)
const OPS_PER_MESSAGE = 3; // 1 write (Worker) + 1 read (pull) + 1 delete (ack)

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarize(values) {
  if (!values.length) return { count: 0, minMs: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    count: values.length,
    minMs: Number(Math.min(...values).toFixed(2)),
    avgMs: Number((sum / values.length).toFixed(2)),
    p50Ms: percentile(values, 50),
    p95Ms: percentile(values, 95),
    maxMs: Number(Math.max(...values).toFixed(2)),
  };
}

function makeConfig(dbPath) {
  return loadConfig({
    mode: 'live',
    stagingRecipient: TEST_PHONE,
    dbPath,
    mailboxMode: 'local',
    hermes: { enabled: false, mode: 'auto', endpoint: '', timeoutMs: 1000, cliCommand: '' },
    dashboardAuth: { enabled: true, adminPassword: TEST_PASS, sessionSecret: TEST_SESSION_SECRET },
    meta: {
      accessToken: 'benchmark-token',
      phoneNumberId: NASALUX_SENDER_ID,
      appSecret: TEST_SECRET,
      webhookVerifyToken: TEST_VERIFY,
      apiVersion: 'v25.0',
      templateName: 'nasalux_cod_order_confirm',
      templateLanguage: 'en',
      confirmedTemplateName: 'nasalux_cod_order_confirmed',
    },
  });
}

function signMetaPayload(payloadObj) {
  const raw = JSON.stringify(payloadObj);
  const sig = 'sha256=' + createHmac('sha256', TEST_SECRET).update(raw).digest('hex');
  return { raw, sig };
}

export function computeCloudflareQueueCostModel() {
  const scenarios = [
    { name: 'idle_0_orders', ordersPerDay: 0, activeMinutesPerDay: 0, warmMinutesPerDay: 0 },
    { name: 'low_10_orders', ordersPerDay: 10, activeMinutesPerDay: 30, warmMinutesPerDay: 30 },
    { name: 'medium_50_orders', ordersPerDay: 50, activeMinutesPerDay: 120, warmMinutesPerDay: 90 },
    { name: 'high_200_orders', ordersPerDay: 200, activeMinutesPerDay: 360, warmMinutesPerDay: 180 },
  ];

  const strategies = [
    {
      id: 'baseline_15s_fixed_extra_page',
      label: 'Baseline 15s fixed + extra page-1 empty pull',
      pollOpsPerDay: () => 86_400 / 15,
      extraPullOpsPerOrder: WEBHOOKS_PER_ORDER_LIFECYCLE,
    },
    {
      id: 'naive_1s_fixed',
      label: 'Naive 1s fixed polling',
      pollOpsPerDay: () => 86_400,
      extraPullOpsPerOrder: 0,
    },
    {
      id: 'naive_3s_fixed',
      label: 'Naive 3s fixed polling',
      pollOpsPerDay: () => 86_400 / 3,
      extraPullOpsPerOrder: 0,
    },
    {
      id: 'adaptive_2s_5s_30s',
      label: 'Adaptive (2s active / 5s warm / 30s idle) + early break',
      pollOpsPerDay: (s) => {
        const activeSecs = s.activeMinutesPerDay * 60;
        const warmSecs = s.warmMinutesPerDay * 60;
        const idleSecs = Math.max(0, 86_400 - activeSecs - warmSecs);
        return Math.round(activeSecs / 2 + warmSecs / 5 + idleSecs / 30);
      },
      extraPullOpsPerOrder: 0,
    },
    {
      id: 'adaptive_2s_5s_60s',
      label: 'Adaptive (2s active / 5s warm / 60s idle) + early break (Implemented)',
      pollOpsPerDay: (s) => {
        const activeSecs = s.activeMinutesPerDay * 60;
        const warmSecs = s.warmMinutesPerDay * 60;
        const idleSecs = Math.max(0, 86_400 - activeSecs - warmSecs);
        return Math.round(activeSecs / 2 + warmSecs / 5 + idleSecs / 60);
      },
      extraPullOpsPerOrder: 0,
    },
  ];

  const rows = [];
  for (const sc of scenarios) {
    const messageOpsPerDay = sc.ordersPerDay * WEBHOOKS_PER_ORDER_LIFECYCLE * OPS_PER_MESSAGE;
    const workerReqsPerDay = sc.ordersPerDay * WEBHOOKS_PER_ORDER_LIFECYCLE;
    for (const st of strategies) {
      const pollOps = st.pollOpsPerDay(sc);
      const extraPulls = sc.ordersPerDay * st.extraPullOpsPerOrder;
      const totalOpsPerDay = Math.round(pollOps + extraPulls + messageOpsPerDay);
      const monthlyOps = totalOpsPerDay * 30;
      const freeTierPct = Number(((totalOpsPerDay / CF_FREE_OPS_PER_DAY) * 100).toFixed(1));
      const fitsFreeTier = totalOpsPerDay <= CF_FREE_OPS_PER_DAY;
      const paidMonthlyOverageUsd = Number(
        (Math.max(0, monthlyOps - CF_PAID_INCLUDED_OPS_PER_MONTH) / 1_000_000 * CF_PAID_RATE_PER_MILLION).toFixed(4),
      );
      const paidPlanTotalUsd = fitsFreeTier
        ? 0
        : Number((CF_PAID_BASE_MONTHLY_USD + paidMonthlyOverageUsd).toFixed(4));
      rows.push({
        scenario: sc.name,
        ordersPerDay: sc.ordersPerDay,
        strategy: st.id,
        label: st.label,
        pollOpsPerDay: Math.round(pollOps),
        messageOpsPerDay,
        extraPullsPerDay: extraPulls,
        totalOpsPerDay,
        monthlyOps,
        freeTierPct,
        fitsFreeTier,
        workerReqsPerDay,
        fitsWorkerFreeTier: workerReqsPerDay <= CF_WORKER_FREE_REQS_PER_DAY,
        paidMonthlyOverageUsd,
        paidPlanTotalUsd,
      });
    }
  }
  return {
    assumptions: {
      cfFreeOpsPerDay: CF_FREE_OPS_PER_DAY,
      cfWorkerFreeReqsPerDay: CF_WORKER_FREE_REQS_PER_DAY,
      cfWorkerFreeCpuMs: CF_WORKER_FREE_CPU_MS,
      cfPaidBaseMonthlyUsd: CF_PAID_BASE_MONTHLY_USD,
      cfPaidIncludedOpsPerMonth: CF_PAID_INCLUDED_OPS_PER_MONTH,
      cfPaidRatePerMillionUsd: CF_PAID_RATE_PER_MILLION,
      webhooksPerOrderLifecycle: WEBHOOKS_PER_ORDER_LIFECYCLE,
      opsPerMessage: OPS_PER_MESSAGE,
    },
    rows,
  };
}

async function loginCookie(baseUrl) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: TEST_PASS }),
  });
  assert.equal(res.status, 200, 'Dashboard login must succeed in benchmark');
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie, 'Session cookie expected');
  return setCookie.split(';')[0];
}

function openSseStream(baseUrl, cookie, lastEventId) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${baseUrl}/api/events`);
    const headers = { Cookie: cookie, Accept: 'text/event-stream' };
    if (lastEventId !== undefined) headers['Last-Event-ID'] = String(lastEventId);

    const req = http.request(url, { method: 'GET', headers }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE HTTP ${res.statusCode}`));
        return;
      }
      const events = [];
      let buffer = '';
      let current = { id: null, event: 'message', data: [] };
      const waiters = [];

      const flushFrame = () => {
        if (current.data.length === 0 && current.id === null && current.event === 'message') return;
        const evt = {
          id: current.id,
          event: current.event,
          data: current.data.join('\n'),
          receivedMonoMs: performance.now(),
        };
        try {
          evt.json = JSON.parse(evt.data);
        } catch {
          evt.json = null;
        }
        events.push(evt);
        current = { id: null, event: 'message', data: [] };
        for (let i = waiters.length - 1; i >= 0; i--) {
          const w = waiters[i];
          if (w.predicate(evt)) {
            waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(evt);
          }
        }
      };

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          if (line === '') {
            flushFrame();
          } else if (line.startsWith(':')) {
            // heartbeat comment
          } else if (line.startsWith('id:')) {
            current.id = line.slice(3).trim();
          } else if (line.startsWith('event:')) {
            current.event = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            current.data.push(line.slice(5).trimStart());
          }
        }
      });

      resolve({
        events,
        waitFor(predicate, timeoutMs = 3000, fromIndex = 0) {
          const hit = events.slice(fromIndex).find(predicate);
          if (hit) return Promise.resolve(hit);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              const pos = waiters.findIndex((w) => w.resolve === resWait);
              if (pos !== -1) waiters.splice(pos, 1);
              rejWait(new Error(`SSE waitFor timeout after ${timeoutMs}ms`));
            }, timeoutMs);
            waiters.push({ predicate, resolve: resWait, timer });
          });
        },
        close() {
          req.destroy();
        },
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function runBenchmarks() {
  const ITERATIONS = 25;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'nasalux-perf-bench-'));
  const dbPath = path.join(tmpDir, 'bench.db');
  const config = makeConfig(dbPath);
  const db = createDatabase(dbPath);

  const results = {
    generatedAtUtc: new Date().toISOString(),
    iterationsPerSuite: ITERATIONS,
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      isolatedTempDb: true,
      mockedTransports: true,
    },
    cloudflareCostModel: computeCloudflareQueueCostModel(),
    benchmarks: {},
  };

  try {
    // 1. Outbound + Cloudflare Queue Backlog-Lag + Confirmation Receipt Benchmark (>=25 iterations)
    const queueRows = [];
    let pullCount = 0;
    let ackCount = 0;
    let simulateBacklogLag = false;
    const cfSettings = {
      CF_ACCOUNT_ID: '1'.repeat(32),
      CF_QUEUE_ID: '2'.repeat(32),
      CF_QUEUE_TOKEN: 'benchmark-token',
    };

    const cfTransport = async (endpoint) => {
      await delay(15); // simulated 15ms CF HTTP RTT
      if (endpoint.endsWith('/pull')) {
        pullCount++;
        const batch = queueRows.splice(0, 25);
        // Simulate Cloudflare eventual consistency: report backlog=1 on empty pull
        const backlog = batch.length === 0 && simulateBacklogLag ? 1 : 0;
        return Response.json({
          success: true,
          result: { messages: batch, message_backlog_count: backlog },
        });
      }
      if (endpoint.endsWith('/ack')) {
        ackCount++;
        return Response.json({ success: true, result: {} });
      }
      throw new Error(`Unexpected CF endpoint ${endpoint}`);
    };

    const metaSends = [];
    const simulatedMetaRttMs = 40;
    const metaTransport = async (_url, init) => {
      await delay(simulatedMetaRttMs);
      const body = JSON.parse(String(init?.body ?? '{}'));
      metaSends.push(body);
      return Response.json({
        messages: [{ id: `wamid.bench.${metaSends.length}` }],
      });
    };

    const drain = cloudflareInbox(db, config, cfSettings, cfTransport);
    const services = stagingServices(db, config, metaTransport, drain);

    const orderCreateToSentLatencies = [];
    const confirmWithBacklogTotalLatencies = [];
    const confirmLocalOverheadLatencies = [];
    const pullCallsPerConfirm = [];
    let allReceiptsFlushedSameTick = true;

    for (let i = 0; i < ITERATIONS; i++) {
      const orderNum = `BENCH-${i + 1}`;
      simulateBacklogLag = false;
      const t0 = performance.now();
      createOrder(
        db,
        {
          orderNumber: orderNum,
          customerName: `Benchmark Customer ${i + 1}`,
          phone: TEST_PHONE,
          paymentMethod: 'COD',
          amountInr: 499,
          items: [{ title: 'Test Product', qty: 1, priceInr: 499 }],
          whatsappOptIn: true,
        },
        config,
      );
      await services.tick();
      orderCreateToSentLatencies.push(performance.now() - t0);

      const sentInitial = metaSends[metaSends.length - 1];
      assert.ok(sentInitial?.template?.components?.[1]?.parameters?.[0]?.payload);
      const confirmPayload = sentInitial.template.components[1].parameters[0].payload;
      const { raw, sig } = signMetaPayload({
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
                      id: `wamid.in.confirm.${i}`,
                      from: TEST_PHONE.slice(1),
                      timestamp: String(Math.floor(Date.now() / 1000)),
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

      const workerResp = await worker.fetch(
        new Request('https://example.invalid/webhooks/whatsapp', {
          method: 'POST',
          body: raw,
          headers: { 'x-hub-signature-256': sig },
        }),
        {
          META_APP_SECRET: TEST_SECRET,
          META_WEBHOOK_VERIFY_TOKEN: TEST_VERIFY,
          INCOMING: {
            send: async (sealed) => {
              queueRows.push({
                body: sealed,
                lease_id: `lease-${i}`,
                timestamp_ms: Date.now(),
              });
            },
          },
        },
      );
      assert.equal(workerResp.status, 200);

      const pullsBefore = pullCount;
      const sendsBefore = metaSends.length;
      simulateBacklogLag = true;
      const tConfirm0 = performance.now();
      await services.tick();
      const tConfirmElapsed = performance.now() - tConfirm0;
      simulateBacklogLag = false;

      if (metaSends.length <= sendsBefore) {
        allReceiptsFlushedSameTick = false;
      }
      confirmWithBacklogTotalLatencies.push(tConfirmElapsed);
      // Subtract simulated network waits (1 CF pull + 1 CF ack + 1 Meta POST) to show pure local overhead
      confirmLocalOverheadLatencies.push(Math.max(0, tConfirmElapsed - (15 + 15 + simulatedMetaRttMs)));
      pullCallsPerConfirm.push(pullCount - pullsBefore);
    }

    results.benchmarks.outboundAndBacklogDecoupling = {
      simulatedCfPullAckRttMs: 15,
      simulatedMetaRttMs,
      orderCreateToSentMs: summarize(orderCreateToSentLatencies),
      confirmWithBacklogLag: {
        allFlushedInSameTick: allReceiptsFlushedSameTick,
        totalTickWithNetworkMs: summarize(confirmWithBacklogTotalLatencies),
        pureLocalOverheadMs: summarize(confirmLocalOverheadLatencies),
        avgCfPullCallsPerTick: Number(
          (pullCallsPerConfirm.reduce((a, b) => a + b, 0) / pullCallsPerConfirm.length).toFixed(2),
        ),
      },
      totalPulls: pullCount,
      totalAcks: ackCount,
    };

    // 2. HTTP Server + SSE Order Create + Owner Reply + Last-Event-ID Replay (>=25 iterations)
    const simulatedSlowMetaRttMs = 200;
    const app = createApp({
      db,
      config,
      whatsappTransport: async (_url, init) => {
        await delay(simulatedSlowMetaRttMs);
        const body = JSON.parse(String(init?.body ?? '{}'));
        return Response.json({ messages: [{ id: `wamid.reply.${Date.now()}.${Math.random()}` }], echo: body.type });
      },
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const cookie = await loginCookie(baseUrl);
      const benchOrder = listOrders(db, { queue: 'all' }).orders.find((o) => o.orderNumber === 'BENCH-1');
      assert.ok(benchOrder, 'BENCH-1 order should exist');

      const sse = await openSseStream(baseUrl, cookie);
      const connectedEvt = await sse.waitFor((e) => e.event === 'connected', 2000);
      const initialLastEventId = connectedEvt.json?.lastEventId ?? 0;

      // 2a. Order creation -> SSE order.updated delivery latency (25 iterations)
      const orderCreateApiMs = [];
      const orderCreateSseMs = [];
      for (let i = 0; i < ITERATIONS; i++) {
        const orderNum = `SSE-ORD-${i + 1}`;
        const fromIdx = sse.events.length;
        const t0 = performance.now();
        const waitOrderEvt = sse.waitFor(
          (e) => e.event === 'order.updated' && e.json?.order?.orderNumber === orderNum,
          2000,
          fromIdx,
        );
        const res = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({
            orderNumber: orderNum,
            customerName: `SSE Customer ${i + 1}`,
            phone: TEST_PHONE,
            paymentMethod: 'COD',
            amountInr: 499,
            items: [{ title: 'Dye Comb', qty: 1, priceInr: 499 }],
            whatsappOptIn: true,
          }),
        });
        orderCreateApiMs.push(performance.now() - t0);
        assert.equal(res.status, 201);
        const pushed = await waitOrderEvt;
        orderCreateSseMs.push(pushed.receivedMonoMs - t0);
      }

      // 2b. Manual owner reply: optimistic SSE broadcast vs HTTP completion (25 iterations)
      const ownerReplyHttpMs = [];
      const ownerReplySseQueuedMs = [];
      const ownerReplySseSentMs = [];
      for (let r = 0; r < ITERATIONS; r++) {
        const reqId = `benchreq_${Date.now()}_${r}`;
        const fromIdx = sse.events.length;
        const t0 = performance.now();
        const waitQueued = sse.waitFor(
          (e) => e.event === 'message.created' && e.json?.clientRequestId === reqId,
          2000,
          fromIdx,
        );
        const waitSent = sse.waitFor(
          (e) => e.event === 'message.status' && e.json?.message?.id === `manual_${reqId}` && e.json?.message?.deliveryStatus === 'SENT',
          2000,
          fromIdx,
        );
        const replyRes = await fetch(`${baseUrl}/api/orders/${benchOrder.id}/owner-reply`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ text: `Bench reply ${r}`, clientRequestId: reqId, requestId: reqId }),
        });
        ownerReplyHttpMs.push(performance.now() - t0);
        assert.equal(replyRes.status, 200);
        const qEvt = await waitQueued;
        const sEvt = await waitSent;
        ownerReplySseQueuedMs.push(qEvt.receivedMonoMs - t0);
        ownerReplySseSentMs.push(sEvt.receivedMonoMs - t0);
      }

      // 2c. Last-Event-ID replay test
      const replaySse = await openSseStream(baseUrl, cookie, initialLastEventId);
      const replayed = await replaySse.waitFor((e) => e.event !== 'connected', 1500).catch(() => null);
      const replaySupported = Boolean(replayed);
      replaySse.close();
      sse.close();

      results.benchmarks.sseAndOwnerReply = {
        sseSupported: true,
        replaySupported,
        simulatedSlowMetaRttMs,
        orderCreateApiMs: summarize(orderCreateApiMs),
        orderCreateToSsePushMs: summarize(orderCreateSseMs),
        ownerReplyOptimisticSseBroadcastMs: summarize(ownerReplySseQueuedMs),
        ownerReplyHttpCompletionMs: summarize(ownerReplyHttpMs),
        ownerReplySseSentStatusMs: summarize(ownerReplySseSentMs),
      };

      // 3. SQLite scale benchmark (>= 200 orders + multiple messages)
      for (let i = 0; i < 160; i++) {
        createOrder(
          db,
          {
            orderNumber: `SCALE-${i + 1}`,
            customerName: `Scale User ${i + 1}`,
            phone: TEST_PHONE,
            paymentMethod: i % 2 === 0 ? 'COD' : 'PREPAID',
            amountInr: 499 + i,
            items: [{ title: 'Dye Comb', qty: 1, priceInr: 499 }],
            whatsappOptIn: true,
          },
          config,
        );
      }

      const listOrdersLatencies = [];
      for (let i = 0; i < ITERATIONS; i++) {
        const t0 = performance.now();
        const res = listOrders(db, { queue: 'all' });
        listOrdersLatencies.push(performance.now() - t0);
        assert.ok(res.orders.length >= 200);
      }

      const detailLatencies = [];
      for (let i = 0; i < ITERATIONS; i++) {
        const t0 = performance.now();
        getOrderDetail(db, benchOrder.id);
        detailLatencies.push(performance.now() - t0);
      }

      const tPerf0 = performance.now();
      const perfRes = await fetch(`${baseUrl}/api/diagnostics/perf`, {
        headers: { Cookie: cookie },
      });
      const perfRtt = performance.now() - tPerf0;
      const perfJson = await perfRes.json();

      results.benchmarks.sqliteAndDiagnostics = {
        totalOrdersInDb: listOrders(db, { queue: 'all' }).orders.length,
        listOrders200Ms: summarize(listOrdersLatencies),
        getOrderDetailMs: summarize(detailLatencies),
        diagnosticsPerfEndpoint: {
          available: perfRes.status === 200,
          httpStatus: perfRes.status,
          rttMs: Number(perfRtt.toFixed(2)),
          sampleCount: perfJson.latency?.sampleCount ?? 0,
          avgLocalProcessingMs: perfJson.latency?.avgLocalProcessingMs ?? null,
          p95LocalProcessingMs: perfJson.latency?.p95LocalProcessingMs ?? null,
          avgMetaApiRttMs: perfJson.latency?.avgMetaApiRttMs ?? null,
          avgEdgeToLocalMs: perfJson.latency?.avgEdgeToLocalMs ?? null,
        },
      };
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }

  return results;
}

const out = await runBenchmarks();
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log('=== Nasalux Performance Benchmark ===');
  console.log(JSON.stringify(out, null, 2));
}
