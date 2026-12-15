import express from 'express';
import type { Request, Response } from 'express';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { timingSafeEqual, createHash } from 'node:crypto';
import type { AppConfig } from './types.ts';
import { createApp } from './app.ts';
import type { ShopifySync } from './integrations/shopifySync.ts';
import { codAutomation } from './integrations/codAutomation.ts';
import { addMinutesIso, createOrder, getOrderDetail, handleWhatsAppStatusUpdate, HELP_ACK, ORDER_CONFIRMED_ACK } from './orderService.ts';
import { runSchedulerTick } from './schedulerService.ts';
import { MetaCloudWhatsAppProvider, processMetaWhatsAppWebhook, verifyMetaWebhookSignature } from './integrations/whatsappAdapter.ts';
import { runInTransaction } from './db.ts';
import { getTimingSettings, getNowDate } from './clockService.ts';
import { emitDiagnosticsUpdate, getRealtimeHub, recordLatencyTrace } from './realtime.ts';
import { isStagingOutboundEligible, selectFlushableOutboundMessages } from './outboundQueue.ts';

export const NASALUX_SENDER_ID = '1543368302191108';

const activeFlushes = new WeakMap<DatabaseSync, Promise<void>>();

function matches(actual: string, expected: string) {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

export function stagingServices(db: DatabaseSync, config: AppConfig, transport: typeof fetch = fetch,
    drainInbox?: () => Promise<boolean>, shopifyReader?: ShopifySync, now=Date.now) {
  const rawPhone = config.stagingRecipient;
  if (!rawPhone || !/^\+[1-9]\d{7,14}$/.test(rawPhone)) throw Error('Set one staging recipient in international format.');
  const phone: string = rawPhone;
  const automation = shopifyReader && config.verifiedSender && config.dashboardAuth.enabled &&
    config.mode==='live' && config.meta.phoneNumberId===NASALUX_SENDER_ID
    ? codAutomation(db,config,shopifyReader,now) : undefined;
  const provider = new MetaCloudWhatsAppProvider(config.meta, transport);
  function fail(messageId: string, reason: string) {
    handleWhatsAppStatusUpdate(db, config, { messageId, status: 'FAILED', failureReason: reason });
    db.prepare("UPDATE staging_claims SET outcome='review' WHERE message_id=?").run(messageId);
  }
  // A crash after the provider accepted a send is ambiguous. Never replay it automatically.
  for (const row of db.prepare("SELECT message_id FROM staging_claims WHERE outcome='sending'").all()) {
    runInTransaction(db, () => fail(String(row.message_id), 'Previous send outcome unknown. Review before sending again.'));
  }
  const hub = getRealtimeHub(db);
  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const inboxClean = drainInbox ? await drainInbox() : true;
      automation?.inbox(inboxClean);
      // Deliver persisted outbound work immediately even when inbox still has backlog;
      // only gate automated reminders on a clean inbox drain.
      await flush(inboxClean);
      if (inboxClean) {
        runSchedulerTick(db, config);
        await flush(inboxClean);
      }
    } catch(error) {
      automation?.inbox(false);
      throw error;
    } finally { busy = false; }
  }
  let rerunFlush = false;
  async function flushOnce(clean:boolean) {
    const rows = selectFlushableOutboundMessages(db);
    let suppressedCount = 0;
    for (const row of rows) {
      const id = String(row.id);
      let order = getOrderDetail(db, String(row.order_id)).order;
      const receipt = row.template_name === ORDER_CONFIRMED_ACK;
      const help = row.template_name === HELP_ACK;
      // Immediate flush callbacks can run inside createOrder before enrollment commits.
      // Only a tick that has already drained the inbox can send customer prompts.
      if(order.phone!==phone && !clean && !receipt && !help) continue;
      const live=automation?.enrolled(order.id);
      let allowed=true;
      if(live && automation) {
        const decision=await automation.authorize(order,row.template_name);
        if(decision==='wait') continue;
        order=getOrderDetail(db,order.id).order;
        allowed=decision==='send' && automation.current(live.generation);
        if(!allowed) {
          db.prepare(`UPDATE orders SET next_reminder_at=NULL,reminders_stopped=1,
            needs_action=1,action_reason='Shopify details changed. Review before contacting the customer.'
            WHERE id=? AND confirmation_status='AWAITING_CONFIRMATION'`).run(order.id);
        }
      }
      const target=live?order.phone:phone;
      if (!allowed || !target || !isStagingOutboundEligible(order, row.template_name, target)) {
        const res = db.prepare("INSERT OR IGNORE INTO staging_claims VALUES (?, 'suppressed')").run(id);
        if (res.changes) suppressedCount += 1;
        continue;
      }
      if (!db.prepare("INSERT OR IGNORE INTO staging_claims VALUES (?, 'sending')").run(id).changes) continue;
      const createdMs = Date.parse(String(row.created_at));
      const queueWaitMs = Number.isFinite(createdMs) ? Math.max(0, Date.now() - createdMs) : null;
      const startMono = performance.now();
      let metaRttMs: number | null = null;
      try {
        if (help && !(getNowDate(db).getTime() - createdMs < 24 * 60 * 60 * 1000)) {
          const txStart = performance.now();
          runInTransaction(db, () => fail(id, 'Help reply expired. Review before contacting the customer.'));
          const dbTxMs = Math.round((performance.now() - txStart) * 100) / 100;
          recordLatencyTrace(db, {
            orderId: order.id,
            messageId: id,
            traceType: 'outbound_flush',
            dbTxMs,
            queueWaitMs,
            totalLocalMs: Math.round((performance.now() - startMono) * 100) / 100,
          });
          emitDiagnosticsUpdate(db);
          continue;
        }
        const metaStart = performance.now();
        const result = help
          ? await provider.sendTextMessage({toPhone:target, messageId:id, text:String(row.body)})
          : receipt
          ? await provider.sendOrderConfirmedTemplate({order, messageId:id})
          : await provider.sendConfirmationTemplate({order, messageId:id, attemptNumber:order.attemptsCount});
        metaRttMs = Math.round((performance.now() - metaStart) * 100) / 100;
        if (result.deliveryStatus !== 'SENT') {
          const httpStatus = result.httpStatus ?? 0;
          const code = Number.isSafeInteger(result.metaErrorCode) ? String(result.metaErrorCode) : 'unavailable';
          const reason = httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408
            ? `Meta rejected this request (HTTP ${httpStatus}, Meta code ${code}).`
            : `Send outcome unknown (HTTP ${httpStatus}, Meta code ${code}). Review before sending again.`;
          const txStart = performance.now();
          runInTransaction(db, () => fail(id, reason));
          const dbTxMs = Math.round((performance.now() - txStart) * 100) / 100;
          recordLatencyTrace(db, {
            orderId: order.id,
            messageId: id,
            traceType: 'outbound_flush',
            metaRttMs,
            dbTxMs,
            queueWaitMs,
            totalLocalMs: Math.round((performance.now() - startMono) * 100) / 100,
          });
          emitDiagnosticsUpdate(db);
          continue;
        }
        const txStart = performance.now();
        runInTransaction(db, () => {
          db.prepare('UPDATE messages SET external_message_id=? WHERE id=?').run(result.externalMessageId, id);
          handleWhatsAppStatusUpdate(db, config, {messageId:id, status:'SENT'});
          db.prepare("UPDATE staging_claims SET outcome='accepted' WHERE message_id=?").run(id);
          if (receipt || help) return;
          const timings = getTimingSettings(db, config.defaultTimings);
          if (order.attemptsCount >= 3) {
            // Only stop after Meta accepts the queued final reminder.
            db.prepare(`UPDATE orders SET reminders_stopped=1, next_reminder_at=NULL
              WHERE id=? AND confirmation_status='AWAITING_CONFIRMATION'`).run(order.id);
            return;
          }
          const delay = order.attemptsCount === 1 ? timings.reminder1DelayMinutes
            : Math.max(1, timings.reminder2DelayMinutes - timings.reminder1DelayMinutes);
          const next = addMinutesIso(getNowDate(db), delay);
          db.prepare("UPDATE orders SET next_reminder_at=? WHERE id=? AND reminders_stopped=0 AND confirmation_status='AWAITING_CONFIRMATION'").run(next,order.id);
        });
        const dbTxMs = Math.round((performance.now() - txStart) * 100) / 100;
        hub.markActivity();
        recordLatencyTrace(db, {
          orderId: order.id,
          messageId: id,
          traceType: 'outbound_flush',
          metaRttMs,
          dbTxMs,
          queueWaitMs,
          totalLocalMs: Math.round((performance.now() - startMono) * 100) / 100,
        });
        emitDiagnosticsUpdate(db);
      } catch {
        const txStart = performance.now();
        runInTransaction(db, () => fail(id, 'Send outcome unknown. Check Meta before attempting another send.'));
        const dbTxMs = Math.round((performance.now() - txStart) * 100) / 100;
        recordLatencyTrace(db, {
          orderId: order.id,
          messageId: id,
          traceType: 'outbound_flush',
          metaRttMs,
          dbTxMs,
          queueWaitMs,
          totalLocalMs: Math.round((performance.now() - startMono) * 100) / 100,
        });
        emitDiagnosticsUpdate(db);
      }
    }
    if (suppressedCount > 0) {
      emitDiagnosticsUpdate(db);
    }
  }
  async function flush(clean=false) {
    const existing = activeFlushes.get(db);
    if (existing) {
      rerunFlush = true;
      await existing;
      return;
    }
    let run: Promise<void> | undefined;
    run = (async () => {
      try {
        do {
          rerunFlush = false;
          await flushOnce(clean);
        } while (rerunFlush);
      } finally {
        if (activeFlushes.get(db) === run) {
          activeFlushes.delete(db);
        }
      }
    })();
    activeFlushes.set(db, run);
    await run;
  }

  // A dedicated listener for the tunnel. No dashboard, static files, simulator or Shopify routes.
  const callback = express();
  callback.disable('x-powered-by');
  const route = '/webhooks/whatsapp';
  callback.get(route, (req, res) => {
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (req.query['hub.mode'] !== 'subscribe' || typeof challenge !== 'string' ||
        typeof token !== 'string' || !matches(token, config.meta.webhookVerifyToken)) {
      res.sendStatus(403); return;
    }
    res.type('text/plain').send(challenge);
  });
  callback.post(route, express.raw({type:'application/json', limit:'1mb'}), async (req, res) => {
    const signature = req.get('x-hub-signature-256');
    if (!Buffer.isBuffer(req.body) || !verifyMetaWebhookSignature(req.body, signature, config.meta.appSecret)) {
      res.sendStatus(401); return;
    }
    try {
      await processMetaWhatsAppWebhook(db, config, req.body, {'x-hub-signature-256':signature});
      res.sendStatus(200);
    } catch { res.sendStatus(500); }
  });
  callback.use((_req, res) => { res.sendStatus(404); });
  callback.use((_err: unknown,_req: Request,res: Response,_next: express.NextFunction) => {res.sendStatus(400);});

  const owner = express();
  owner.use((req, res, next) => {
    if (req.hostname !== '127.0.0.1' && req.hostname !== 'localhost') {res.sendStatus(403);return;}
    const allowed = matches(req.get('authorization') ?? '', 'Basic '+Buffer.from('owner:'+config.dashboardAuth.adminPassword).toString('base64'));
    if (!allowed) {res.set('WWW-Authenticate','Basic realm="Nasalux staging"').sendStatus(401);return;}
    if (req.method !== 'GET' && req.get('origin') !== 'http://'+req.get('host')) {res.sendStatus(403);return;}
    next();
  });
  const sampleNumber = 'NX-WA-STAGING-01';
  function latestSample() {
    const row = db.prepare('SELECT order_id AS id FROM staging_sample_retries ORDER BY seq DESC LIMIT 1').get()
      ?? db.prepare('SELECT id FROM orders WHERE order_number=?').get(sampleNumber);
    return row ? getOrderDetail(db, String(row.id)) : null;
  }
  function mayRetry(detail: ReturnType<typeof latestSample>) {
    if (!detail || detail.order.phone !== phone || !detail.order.whatsappOptIn) return false;
    // A new sample is explicit, including when the previous test predates receipts.
    if (detail.order.confirmationStatus === 'AWAITING_CONFIRMATION' &&
        detail.order.attemptsCount === 3 && detail.order.remindersStopped && !detail.order.needsAction) {
      return detail.messages.some(m => m.templateName === 'order_confirmation_final_v1' &&
        ['SENT', 'DELIVERED', 'READ'].includes(m.deliveryStatus));
    }
    if (detail.order.confirmationStatus === 'CANCELLED' ||
        detail.order.conversationStatus === 'CLOSED' ||
        detail.order.confirmationStatus === 'CUSTOMER_CONFIRMED' ||
        (detail.order.confirmationStatus === 'ON_HOLD' && detail.order.actionReason === 'CUSTOMER_REQUESTED_HELP')) {
      return !detail.messages.some(m => (m.templateName === ORDER_CONFIRMED_ACK || m.templateName === HELP_ACK)
        && m.deliveryStatus === 'QUEUED' && !db.prepare("SELECT 1 FROM staging_claims WHERE message_id=? AND outcome='suppressed'").get(m.id));
    }
    if (detail.order.confirmationStatus !== 'ON_HOLD' || detail.messages.length !== 1) return false;
    const first = detail.messages[0];
    return first.direction === 'OUTBOUND' && first.deliveryStatus === 'FAILED' &&
      (first.failureReason === 'Meta rejected the template. Check template, recipient, token and API version.' ||
       first.failureReason?.startsWith('Meta rejected this request (HTTP '));
  }
  function createSample(orderNumber:string) {
    return createOrder(db,{orderNumber,customerName:'Nasalux tester',phone,paymentMethod:'COD',amountInr:499,
      items:[{title:'2-in-1 Hair Color Dye Stick Comb',qty:1,priceInr:499}],whatsappOptIn:true},config).order;
  }
  owner.get('/staging', (_req, res) => {
    const latest = latestSample();
    const retry = latest && mayRetry(latest)
      ? `<form method="post" action="/staging/retry/${encodeURIComponent(latest.order.id)}"><button>Send fresh test order</button></form>`
      : '';
    res.type('html').send(`<!doctype html><meta name="viewport" content="width=device-width"><title>Nasalux staging</title>
<style>body{font:17px system-ui;max-width:44rem;margin:8vh auto;padding:1rem;color:#17352c}button,a{font:inherit}button{padding:.7rem 1rem;cursor:pointer}pre{white-space:pre-wrap}</style>
<h1>Nasalux WhatsApp test</h1>
${config.meta.phoneNumberId === NASALUX_SENDER_ID ? '<p><strong>Nasalux • 3937</strong> — Real sender. Meta fees may apply. Test recipient only.</p>' : ''}
<p>Send one sample COD order for ₹499 to your verified test phone.</p>
<form method="post" action="/staging/sample"><button>Create or view test order</button></form>
${retry}<h2>Order status</h2><pre id="status">Loading…</pre><a href="/${latest ? '?orderId='+encodeURIComponent(latest.order.id) : ''}">Open order dashboard</a>
<script>async function refresh(){const r=await fetch('/staging/status');if(r.ok)document.querySelector('#status').textContent=await r.text()}refresh();let fallback=null;function stopFallback(){if(fallback){clearInterval(fallback);fallback=null}}function startFallback(){if(!fallback)fallback=setInterval(refresh,15000)}if(window.EventSource){const es=new EventSource('/staging/events');const onEvt=()=>refresh();es.addEventListener('open',()=>{stopFallback();refresh()});es.addEventListener('resync',onEvt);es.addEventListener('order.updated',onEvt);es.addEventListener('message.created',onEvt);es.addEventListener('message.status',onEvt);es.onerror=()=>startFallback()}else{fallback=setInterval(refresh,15000)}</script>`);
  });
  owner.get('/staging/events', (req, res) => {
    hub.subscribe(req, res);
  });
  owner.get('/staging/status', (_req, res) => {
    const detail = latestSample();
    if (!detail) {res.type('text').send('No sample order yet.'); return;}
    const {order,messages} = detail;
    res.type('text').send([order.orderNumber, order.confirmationStatus, 'Reminders: '+(order.remindersStopped?'stopped':'scheduled'),
      ...(order.conversationStatus ? ['Conversation: '+order.conversationStatus] : []),
      ...messages.map(m=>(m.templateName === 'owner_manual_reply' ? 'OUTBOUND (owner reply)' :
        m.templateName === HELP_ACK ? 'OUTBOUND (help reply)' :
        m.templateName === ORDER_CONFIRMED_ACK ? 'OUTBOUND (confirmation receipt)' : m.direction)
        +' · '+m.deliveryStatus+(m.failureReason?' · '+m.failureReason:''))].join('\n'));
  });
  owner.post('/staging/sample', async (_req, res) => {
    if (!db.prepare('SELECT id FROM orders WHERE order_number=?').get(sampleNumber)) {
      createSample(sampleNumber);
    }
    await tick();
    res.redirect(303,'/staging');
  });
  owner.post('/staging/retry/:previous', async (req,res) => {
    runInTransaction(db, () => {
      const previous = latestSample();
      if (!previous || previous.order.id !== req.params.previous || !mayRetry(previous)) return;
      const next = Number(db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM staging_sample_retries').get()?.n);
      const order = createSample(sampleNumber+'-R'+next);
      db.prepare('INSERT INTO staging_sample_retries VALUES (?,?,?)').run(next,order.id,previous.order.id);
    });
    await tick();
    res.redirect(303,'/staging');
  });
  owner.use((req,res,next) => {
    const chatAction = req.method === 'POST' && /^\/api\/orders\/[\w-]+\/(owner-reply|conversation)$/.test(req.path);
    const assignReply = req.method === 'POST' && /^\/api\/whatsapp-inbox\/inbox_[\w-]+\/assign$/.test(req.path);
    const codAction=automation && req.method==='POST' && req.path==='/api/shopify/automation';
    if (req.path.startsWith('/webhooks/') || (req.method !== 'GET' && !codAction && !chatAction && !assignReply && !['/api/auth/login','/api/auth/logout'].includes(req.path))) {
      res.sendStatus(403); return;
    }
    next();
  });
  owner.use(createApp({db,config,whatsappTransport:transport,shopifyReader,automation}));
  function close() {
    automation?.close();
    hub.onFlushRequested(null);
    hub.closeAll();
  }
  return {owner,callback,tick,flush,close,automation};
}
