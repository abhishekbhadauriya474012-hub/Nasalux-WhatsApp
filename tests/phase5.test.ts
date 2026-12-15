import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase } from '../src/db.ts';
import type { HermesMinimumContext } from '../src/types.ts';

describe('Phase 5: Hermes Customer-Support Assistant', () => {
  let tmpDir: string;
  let dbPath: string;
  let publicDir: string;
  let db: ReturnType<typeof createDatabase>;
  let server: ReturnType<ReturnType<typeof createApp>['listen']>;
  let baseUrl: string;

  const capturedContexts: Array<{ prompt: string; context: HermesMinimumContext }> = [];
  let mockModelMode: 'http_ok' | 'http_fail' = 'http_fail';

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nasalux-phase5-'));
    dbPath = path.join(tmpDir, 'data', 'demo', 'nasalux-demo.db');
    publicDir = path.join(tmpDir, 'public');
    fs.mkdirSync(publicDir, { recursive: true });
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<h1>Nasalux Phase 5 Test</h1>');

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
        endpoint: 'http://127.0.0.1:19999/hermes-mock',
        timeoutMs: 1000,
        cliCommand: 'hermes',
      },
    });

    db = createDatabase(dbPath);
    const app = createApp({
      db,
      config,
      hermesRunners: {
        httpRunner: async (_endpoint, prompt, context) => {
          capturedContexts.push({ prompt, context });
          if (mockModelMode === 'http_fail') {
            throw new Error('Mock Hermes endpoint offline');
          }
          return JSON.stringify({
            summary: `Model-backed summary for ${context.orderNumber}`,
            intent: 'ADDRESS_CHANGE',
            language: 'hinglish',
            suggestedDraft: `Ji zaroor, order ${context.orderNumber} ke liye apna naya address bhej dein.`,
          });
        },
      },
    });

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

  it('passes only minimum context (no phone, address, tokens, or secrets) to Hermes', async () => {
    mockModelMode = 'http_ok';
    capturedContexts.length = 0;

    const createRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: '#NLX-HRM-MIN',
        customerName: 'Secret Name',
        phone: '+919811112222',
        paymentMethod: 'COD',
        amountInr: 1199,
        items: [{ title: 'Nasalux Strips', qty: 1, priceInr: 1199 }],
        shopifyOrderId: '9988776655',
      }),
    });
    const created = (await createRes.json()) as {
      order: { id: string; phone: string; actionToken: string };
    };

    const replyRes = await fetch(`${baseUrl}/api/simulator/whatsapp/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        fromPhone: created.order.phone,
        text: 'Address change karna hai',
      }),
    });
    assert.equal(replyRes.status, 200);
    const replyData = (await replyRes.json()) as {
      hermesAnalysis: { modelBacked: boolean; providerUsed: string; intent: string };
    };
    assert.equal(replyData.hermesAnalysis.modelBacked, true);
    assert.equal(replyData.hermesAnalysis.providerUsed, 'hermes_http');
    assert.equal(replyData.hermesAnalysis.intent, 'ADDRESS_CHANGE');

    assert.equal(capturedContexts.length, 1);
    const sent = capturedContexts[0];
    assert.deepEqual(Object.keys(sent.context).sort(), [
      'amountInr',
      'confirmationStatus',
      'customerText',
      'itemsSummary',
      'orderNumber',
      'paymentMethod',
    ]);
    assert.equal(sent.prompt.includes('9811112222'), false);
    assert.equal(sent.prompt.includes(created.order.actionToken), false);
    assert.equal(sent.prompt.includes('9988776655'), false);
    assert.equal(sent.prompt.includes('Secret Name'), false);
  });

  it('classifies all 5 required Hindi/English/Hinglish phrases via rule fallback with zero auto-actions', async () => {
    mockModelMode = 'http_fail';

    const testCases: Array<{
      num: string;
      phone: string;
      text: string;
      expectedIntent: string;
      expectedLang: string;
    }> = [
      {
        num: '#NLX-H5-1',
        phone: '+919822000001',
        text: 'haan bhej do',
        expectedIntent: 'CONFIRM_INTENT',
        expectedLang: 'hinglish',
      },
      {
        num: '#NLX-H5-2',
        phone: '+919822000002',
        text: 'haan chahiye par address change hai',
        expectedIntent: 'ADDRESS_CHANGE',
        expectedLang: 'hinglish',
      },
      {
        num: '#NLX-H5-3',
        phone: '+919822000003',
        text: 'cancel please',
        expectedIntent: 'CANCEL_REQUEST',
        expectedLang: 'en',
      },
      {
        num: '#NLX-H5-4',
        phone: '+919822000004',
        text: 'kal delivery ho sakti hai?',
        expectedIntent: 'DELIVERY_ETA_QUESTION',
        expectedLang: 'hinglish',
      },
      {
        num: '#NLX-H5-5',
        phone: '+919822000005',
        text: 'hmm',
        expectedIntent: 'UNCLEAR',
        expectedLang: 'unknown',
      },
    ];

    for (const tc of testCases) {
      const ordRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          orderNumber: tc.num,
          customerName: 'Phase 5 Tester',
          phone: tc.phone,
          paymentMethod: 'COD',
          amountInr: 799,
          items: [{ title: 'Strips', qty: 1, priceInr: 799 }],
        }),
      });
      const ord = ((await ordRes.json()) as { order: { id: string } }).order;

      const replyRes = await fetch(`${baseUrl}/api/simulator/whatsapp/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fromPhone: tc.phone, text: tc.text }),
      });
      assert.equal(replyRes.status, 200);
      const reply = (await replyRes.json()) as {
        order: {
          confirmationStatus: string;
          needsAction: number;
          remindersStopped: number;
          latestHermesAnalysis: {
            originalText: string;
            intent: string;
            language: string;
            summary: string;
            suggestedDraft: string;
            modelBacked: boolean;
            providerUsed: string;
          };
        };
      };

      // CRITICAL SAFETY: never auto-confirms or auto-cancels, and omits dispatch fields
      assert.equal(reply.order.confirmationStatus, 'ON_HOLD');
      assert.equal('dispatchStatus' in reply.order, false);
      assert.equal(reply.order.needsAction, 1);
      assert.equal(reply.order.remindersStopped, 1);

      const analysis = reply.order.latestHermesAnalysis;
      assert.equal(analysis.originalText, tc.text);
      assert.equal(analysis.intent, tc.expectedIntent);
      assert.equal(analysis.language, tc.expectedLang);
      assert.equal(analysis.modelBacked, false);
      assert.equal(analysis.providerUsed, 'rule_fallback');
      assert.ok(analysis.summary.length > 10);
      assert.ok(analysis.suggestedDraft.length > 10);

      // Verify detail endpoint retains hermesAnalysis on inbound message + no handoffs + 2 msgs only
      const detail = (await (await fetch(`${baseUrl}/api/orders/${ord.id}`)).json()) as {
        messages: Array<{ direction: string; hermesAnalysis: unknown }>;
      };
      assert.equal('handoffs' in detail, false);
      assert.equal(detail.messages.length, 2);
      assert.ok(detail.messages[1].hermesAnalysis);
    }
  });

  it('toggles Hermes OFF and runs complete confirmation end-to-end with removed dispatch endpoints returning 404', async () => {
    const getBefore = (await (await fetch(`${baseUrl}/api/settings/hermes`)).json()) as {
      enabled: boolean;
    };
    assert.equal(getBefore.enabled, true);

    const toggleOffRes = await fetch(`${baseUrl}/api/settings/hermes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(toggleOffRes.status, 200);
    const offState = (await toggleOffRes.json()) as { enabled: boolean; providerLabel: string };
    assert.equal(offState.enabled, false);
    assert.match(offState.providerLabel, /Disabled/i);

    // Inbound reply while Hermes OFF produces null hermesAnalysis and does NOT call Hermes
    capturedContexts.length = 0;
    const ordOff = (await (
      await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          orderNumber: '#NLX-OFF-1',
          customerName: 'Hermes Off User',
          phone: '+919822000099',
          paymentMethod: 'COD',
          amountInr: 999,
          items: [{ title: 'Strips', qty: 1, priceInr: 999 }],
        }),
      })
    ).json()) as { order: { id: string; actionToken: string; phone: string } };

    const replyOff = (await (
      await fetch(`${baseUrl}/api/simulator/whatsapp/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fromPhone: ordOff.order.phone, text: 'haan bhej do' }),
      })
    ).json()) as {
      hermesAnalysis: unknown;
      order: { latestHermesAnalysis: unknown; confirmationStatus: string };
    };
    assert.equal(capturedContexts.length, 0);
    assert.equal(replyOff.hermesAnalysis, null);
    assert.equal(replyOff.order.latestHermesAnalysis, null);
    assert.equal(replyOff.order.confirmationStatus, 'ON_HOLD');

    // Re-analyze endpoint returns 409 when Hermes is OFF
    const analyzeOff = await fetch(`${baseUrl}/api/orders/${ordOff.order.id}/hermes-analyze`, {
      method: 'POST',
    });
    assert.equal(analyzeOff.status, 409);

    // Complete full confirmation end-to-end while Hermes OFF
    const confirmRes = await fetch(`${baseUrl}/api/simulator/whatsapp/button`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderId: ordOff.order.id,
        buttonId: 'confirm',
        actionToken: ordOff.order.actionToken,
        fromPhone: ordOff.order.phone,
      }),
    });
    assert.equal(confirmRes.status, 200);
    const confirmed = (await confirmRes.json()) as {
      order: { confirmationStatus: string; nextActionLabel: string };
    };
    assert.equal(confirmed.order.confirmationStatus, 'CUSTOMER_CONFIRMED');
    assert.equal(confirmed.order.nextActionLabel, 'Confirmed');
    assert.equal('dispatchStatus' in confirmed.order, false);

    const handoffRes = await fetch(`${baseUrl}/api/orders/${ordOff.order.id}/dispatch-handoff`, {
      method: 'POST',
    });
    assert.equal(handoffRes.status, 404);

    const shipRes = await fetch(`${baseUrl}/api/orders/${ordOff.order.id}/simulate-shipment`, {
      method: 'POST',
    });
    assert.equal(shipRes.status, 404);

    // Toggle Hermes back ON and test /hermes-analyze
    await fetch(`${baseUrl}/api/settings/hermes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    mockModelMode = 'http_fail';
    const reanalyzeRes = await fetch(`${baseUrl}/api/orders/${ordOff.order.id}/hermes-analyze`, {
      method: 'POST',
    });
    assert.equal(reanalyzeRes.status, 200);
    const reanalyzed = (await reanalyzeRes.json()) as {
      hermesAnalysis: { intent: string };
    };
    assert.equal(reanalyzed.hermesAnalysis.intent, 'CONFIRM_INTENT');
  });
});
