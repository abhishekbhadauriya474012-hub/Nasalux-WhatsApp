import type { DatabaseSync } from 'node:sqlite';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  clearMailbox,
  listAlerts,
  listMailbox,
  resolveAlert,
} from './alertService.ts';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  isRequestAuthenticated,
  signSessionToken,
  verifyPassword,
} from './auth.ts';
import { createBackupSnapshot } from './backupService.ts';
import {
  advanceClock,
  getClockState,
  getNowIso,
  getTimingSettings,
  resetClock,
  setClock,
  updateTimingSettings,
} from './clockService.ts';
import { getIntegrationStatus, validateLiveAuthConfig } from './config.ts';
import { getJournalMode } from './db.ts';
import {
  getHermesSettings,
  type HermesRunners,
  setHermesEnabled,
} from './integrations/hermesService.ts';
import { processShopifyWebhook } from './integrations/shopifyAdapter.ts';
import { getOrderDiagnostics, getPerfDiagnostics, getRealtimeHub } from './realtime.ts';
import { processMetaWhatsAppWebhook } from './integrations/whatsappAdapter.ts';
import {
  analyzeOrderInboundWithHermes,
  assignInboxReply,
  listWhatsAppInbox,
  cancelOrder,
  conversationControls,
  decideConversation,
  createOrder,
  getOrderDetail,
  handleWhatsAppButtonTap,
  handleWhatsAppReply,
  handleWhatsAppStatusUpdate,
  listOrders,
  ownerReply,
  pauseReminders,
  phoneConfirmOrder,
  resolveOrderAction,
  resumeReminders,
} from './orderService.ts';
import { runSchedulerTick } from './schedulerService.ts';
import { recoverOwnerReplies, replyBlockReason, sendOwnerReply } from './ownerMessaging.ts';
import type { AppConfig } from './types.ts';
import type { ShopifySync } from './integrations/shopifySync.ts';
import { AppError, formatIstTimestamp, nowIso } from './utils.ts';

export function createApp(deps: {
  db: DatabaseSync;
  config: AppConfig;
  hermesRunners?: HermesRunners;
  whatsappTransport?: typeof fetch;
  shopifyReader?: ShopifySync;
  automation?: ReturnType<typeof import('./integrations/codAutomation.ts').codAutomation>;
}): express.Express {
  const { db, config, hermesRunners } = deps;
  validateLiveAuthConfig(config);
  recoverOwnerReplies(db, config);

  const app = express();
  if (config.trustProxy) {
    app.set('trust proxy', 1);
  }

  // Raw-body webhook routes MUST be registered BEFORE express.json() for HMAC verification
  app.post(
    '/webhooks/shopify',
    express.raw({ type: '*/*', limit: '2mb' }),
    async (req: Request, res: Response) => {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
      }
      const result = await processShopifyWebhook(db, config, rawBody, headers);
      res.status(200).json(result);
    },
  );

  app.get('/webhooks/whatsapp', (req: Request, res: Response) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (
      mode === 'subscribe' &&
      config.meta.webhookVerifyToken &&
      token === config.meta.webhookVerifyToken &&
      typeof challenge === 'string'
    ) {
      res.status(200).type('text/plain').send(challenge);
      return;
    }

    res.status(403).json({ error: 'Meta webhook verification failed' });
  });

  app.post(
    '/webhooks/whatsapp',
    express.raw({ type: '*/*', limit: '2mb' }),
    async (req: Request, res: Response) => {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
      }
      const result = await processMetaWhatsAppWebhook(db, config, rawBody, headers);
      res.status(200).json(result);
    },
  );

  app.use(express.json({ limit: '1mb' }));

  app.get('/api/auth/session', (req: Request, res: Response) => {
    const authRequired = config.dashboardAuth.enabled;
    const authenticated = isRequestAuthenticated(req, config);
    res.json({
      authRequired,
      authenticated,
      mode: config.mode,
    });
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    const authRequired = config.dashboardAuth.enabled;
    if (!authRequired) {
      res.json({
        ok: true,
        authRequired: false,
        authenticated: true,
        mode: config.mode,
      });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!verifyPassword(password, config.dashboardAuth.adminPassword)) {
      res.status(401).json({ error: 'Invalid password' });
      return;
    }

    const token = signSessionToken(config.dashboardAuth.sessionSecret);
    res.setHeader('Set-Cookie', buildSessionCookie(token, config, req));
    res.json({
      ok: true,
      authRequired: true,
      authenticated: true,
      mode: config.mode,
    });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    res.setHeader('Set-Cookie', buildClearSessionCookie(config, req));
    res.json({
      ok: true,
      authRequired: config.dashboardAuth.enabled,
      authenticated: !config.dashboardAuth.enabled,
      mode: config.mode,
    });
  });

  app.get('/api/health', (req: Request, res: Response) => {
    const authRequired = config.dashboardAuth.enabled;
    const authenticated = isRequestAuthenticated(req, config);
    if (authRequired && !authenticated) {
      res.json({
        ok: true,
        mode: config.mode,
        authRequired: true,
      });
      return;
    }

    const journalMode = getJournalMode(db);
    const clock = getClockState(db);
    res.json({
      ok: true,
      service: 'nasalux-whatsapp',
      staging: Boolean(config.stagingRecipient),
      automation: deps.automation?.status(),
      mode: config.mode,
      authRequired,
      dbPath: config.dbPath,
      dbWalMode: journalMode === 'wal',
      timestampUtc: nowIso(),
      timestampIst: formatIstTimestamp(),
      clock,
    });
  });

  // Protect all remaining /api/* dashboard routes when DASHBOARD_AUTH_ENABLED=true
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (!config.dashboardAuth.enabled) {
      next();
      return;
    }
    if (!isRequestAuthenticated(req, config)) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    next();
  });

  const reader = config.dashboardAuth.enabled && config.stagingRecipient ? deps.shopifyReader : undefined;
  app.get('/api/integrations/status', (_req: Request, res: Response) => {
    res.json({...getIntegrationStatus(config),shopifyReadOnly: Boolean(reader)});
  });

  if (reader) app.get('/api/shopify/orders', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const offset=req.query.offset ?? '0';
    if(typeof offset !== 'string' || !/^\d{1,7}$/.test(offset)) {
      res.status(400).json({error:'Invalid offset'});
      return;
    }
    const period=req.query.period ?? 'last7';
    if(period!=='last7' && period!=='today' && period!=='yesterday') {
      res.status(400).json({error:'Invalid order period'});
      return;
    }
    try {
      const snap=reader.snapshot(Number(offset),period);
      const orders=snap.orders.map(o=>({...o,automationStatus:deps.automation?.orderStatus(o.id)}));
      res.json({...snap,orders,automation:deps.automation?.status()});
    }
    catch { res.status(503).json({error:'Shopify cache unavailable'}); }
  });

  if(reader && deps.automation) app.post('/api/shopify/automation',(req,res)=>{
    res.set('Cache-Control','no-store');
    const { enabled, version, acknowledge } = req.body ?? {};
    if(typeof enabled!=='boolean' || !Number.isSafeInteger(version) ||
      (enabled && acknowledge!=='NEW_COD_WITH_REMINDERS')) {
      res.status(400).json({error:'Confirm the live COD messaging scope first.'});
      return;
    }
    const status=deps.automation!.change(enabled,version);
    if(!status) {
      res.status(409).json({error:'Refresh and check Shopify, WhatsApp and reminder settings.'});
      return;
    }
    res.json(status);
  });

  app.get('/api/events', (req: Request, res: Response) => {
    getRealtimeHub(db).subscribe(req, res);
  });

  app.get('/api/diagnostics/perf', (_req: Request, res: Response) => {
    res.json(getPerfDiagnostics(db));
  });

  app.get('/api/whatsapp-inbox', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({items: listWhatsAppInbox(db, config)});
  });

  app.post('/api/whatsapp-inbox/:id/assign', async (req, res) => {
    if (!req.is('application/json')) throw new AppError(415, 'Expected a JSON assignment.');
    const result = await assignInboxReply(db, config, req.params.id, req.body?.orderId, hermesRunners);
    res.json({ok: true, order: result.order});
  });

  app.get('/api/orders', (req: Request, res: Response) => {
    const queue = typeof req.query.queue === 'string' ? req.query.queue : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const result = listOrders(db, { queue, q });
    res.json(result);
  });

  app.get('/api/orders/:id', (req: Request, res: Response) => {
    const orderId = String(req.params.id ?? '');
    const detail = getOrderDetail(db, orderId);
    res.json({
      ...detail,
      replyBlocked: replyBlockReason(db, config, detail.order),
      conversation: conversationControls(db, config, detail.order),
      diagnostics: getOrderDiagnostics(db, orderId),
    });
  });

  app.post('/api/orders/:id/conversation', (req, res) => {
    if (!req.is('application/json')) throw new AppError(415, 'Expected a JSON request.');
    const order = decideConversation(db, config, req.params.id, req.body?.action, req.body?.revision);
    res.json({ok: true, order});
  });

  app.post('/api/orders', (req: Request, res: Response) => {
    const result = createOrder(db, req.body, config);
    res.status(201).json({
      ok: true,
      order: result.order,
      message: result.message,
      alert: result.alert,
    });
  });

  app.post('/api/orders/:id/cancel', (req: Request, res: Response) => {
    const orderId = String(req.params.id ?? '');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = cancelOrder(db, orderId, reason);
    res.json({
      ok: true,
      order: result.order,
    });
  });

  app.post('/api/orders/:id/owner-reply', async (req: Request, res: Response) => {
    const orderId = String(req.params.id ?? '');
    if (config.mode === 'live') {
      if (!req.is('application/json')) throw new AppError(415, 'Expected a JSON reply.');
      const result = await sendOwnerReply(db, config, orderId, req.body, deps.whatsappTransport);
      if (result.error) {
        res.status(502).json({ok:false, ...result});
        return;
      }
      res.json({ok:true, ...result});
      return;
    }
    const result = ownerReply(db, orderId, req.body);
    res.json({
      ok: true,
      order: result.order,
      message: result.message,
      ...(result.clientRequestId ? { clientRequestId: result.clientRequestId } : {}),
    });
  });

  app.post('/api/orders/:id/pause-reminders', (req: Request, res: Response) => {
    const orderId = String(req.params.id ?? '');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = pauseReminders(db, orderId, reason);
    res.json({
      ok: true,
      order: result.order,
    });
  });

  app.post('/api/orders/:id/resume-reminders', (req: Request, res: Response) => {
    const orderId = String(req.params.id ?? '');
    const result = resumeReminders(db, config, orderId);
    res.json({
      ok: true,
      order: result.order,
    });
  });

  app.post('/api/orders/:id/phone-confirm', (req: Request, res: Response) => {
    const orderId = String(req.params.id ?? '');
    const note = typeof req.body?.note === 'string' ? req.body.note : '';
    const result = phoneConfirmOrder(db, orderId, note);
    res.json({
      ok: true,
      idempotent: result.idempotent,
      order: result.order,
    });
  });

  app.post('/api/orders/:id/resolve-action', (req: Request, res: Response) => {
    const orderId = String(req.params.id ?? '');
    const note = typeof req.body?.note === 'string' ? req.body.note : '';
    const result = resolveOrderAction(db, orderId, note);
    res.json({
      ok: true,
      order: result.order,
    });
  });

  app.post('/api/simulator/whatsapp/button', (req: Request, res: Response) => {
    const result = handleWhatsAppButtonTap(db, req.body, config);
    res.json({
      ok: true,
      idempotent: result.idempotent,
      order: result.order,
      message: result.message,
    });
  });

  app.post('/api/simulator/whatsapp/status', (req: Request, res: Response) => {
    const result = handleWhatsAppStatusUpdate(db, config, req.body);
    res.json({
      ok: true,
      message: result.message,
      order: result.order,
      alert: result.alert,
    });
  });

  app.post('/api/simulator/whatsapp/reply', async (req: Request, res: Response) => {
    const result = await handleWhatsAppReply(db, config, req.body, hermesRunners);
    res.json({
      ok: true,
      ...result,
    });
  });

  app.post('/api/orders/:id/hermes-analyze', async (req: Request, res: Response) => {
    const orderId = String(req.params.id ?? '');
    const messageId = typeof req.body?.messageId === 'string' ? req.body.messageId : undefined;
    const result = await analyzeOrderInboundWithHermes(
      db,
      config,
      orderId,
      messageId,
      hermesRunners,
    );
    res.json({
      ok: true,
      ...result,
    });
  });

  // Demo Clock & Scheduler endpoints
  app.get('/api/demo/clock', (_req: Request, res: Response) => {
    res.json(getClockState(db));
  });

  app.post('/api/demo/clock/advance', (req: Request, res: Response) => {
    const runScheduler = req.body?.runScheduler !== false;
    const clock = advanceClock(db, {
      minutes: req.body?.minutes,
      hours: req.body?.hours,
    });
    const tickResult = runScheduler ? runSchedulerTick(db, config) : null;
    res.json({
      ok: true,
      clock: tickResult?.clock ?? clock,
      tickResult,
    });
  });

  app.post('/api/demo/clock/set', (req: Request, res: Response) => {
    const runScheduler = req.body?.runScheduler !== false;
    const clock = setClock(db, req.body?.isoTime);
    const tickResult = runScheduler ? runSchedulerTick(db, config) : null;
    res.json({
      ok: true,
      clock: tickResult?.clock ?? clock,
      tickResult,
    });
  });

  app.post('/api/demo/clock/reset', (_req: Request, res: Response) => {
    const clock = resetClock(db);
    res.json({
      ok: true,
      clock,
    });
  });

  app.post('/api/demo/scheduler/tick', (_req: Request, res: Response) => {
    const tickResult = runSchedulerTick(db, config);
    res.json({
      ok: true,
      ...tickResult,
    });
  });

  // Owner Alerts, Local Mailbox & Timing Settings
  app.get('/api/alerts', (req: Request, res: Response) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'ALL';
    res.json(listAlerts(db, status));
  });

  app.post('/api/alerts/:id/resolve', (req: Request, res: Response) => {
    const alertId = String(req.params.id ?? '');
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    const alert = resolveAlert(db, alertId, getNowIso(db), note);
    res.json({
      ok: true,
      alert,
    });
  });

  app.get('/api/mailbox', (_req: Request, res: Response) => {
    res.json(listMailbox(db, config));
  });

  app.delete('/api/mailbox', (_req: Request, res: Response) => {
    const result = clearMailbox(db, config);
    res.json({
      ok: true,
      ...result,
    });
  });

  app.get('/api/settings/timings', (_req: Request, res: Response) => {
    res.json(getTimingSettings(db, config.defaultTimings));
  });

  app.patch('/api/settings/timings', (req: Request, res: Response) => {
    if (!req.body || typeof req.body !== 'object') {
      throw new AppError(400, 'Request body is required');
    }
    const timings = updateTimingSettings(db, config.defaultTimings, req.body);
    res.json({
      ok: true,
      ...timings,
    });
  });

  app.get('/api/settings/hermes', (_req: Request, res: Response) => {
    res.json(getHermesSettings(db, config));
  });

  app.post('/api/settings/hermes', (req: Request, res: Response) => {
    if (!req.body || typeof req.body.enabled !== 'boolean') {
      throw new AppError(400, 'enabled (boolean) is required');
    }
    const state = setHermesEnabled(db, config, req.body.enabled);
    res.json({
      ok: true,
      ...state,
    });
  });

  app.post('/api/admin/backup', async (_req: Request, res: Response) => {
    const snapshot = await createBackupSnapshot(db, config);
    res.json({
      ok: true,
      backupPath: snapshot.backupPath,
      filename: snapshot.filename,
      sizeBytes: snapshot.sizeBytes,
      createdAt: snapshot.createdAt,
    });
  });

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  app.use(express.static(config.publicDir));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }

    if (
      err instanceof SyntaxError &&
      'status' in err &&
      (err as { status?: number }).status === 400
    ) {
      res.status(400).json({ error: 'Invalid JSON request body' });
      return;
    }

    const message = err instanceof Error ? err.message : 'Internal server error';
    res.status(500).json({ error: message });
  });

  return app;
}
