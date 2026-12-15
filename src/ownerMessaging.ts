import { customerOrder } from './integrations/codAccess.ts';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { runInTransaction } from './db.ts';
import { getNowIso } from './clockService.ts';
import {
  getOrderDetail,
  handleWhatsAppStatusUpdate,
  insertTimelineEvent,
  mapMessageRow,
  type MessageRow,
  resolveOrderAction,
} from './orderService.ts';
import { isMetaWhatsAppConfigured, MetaCloudWhatsAppProvider } from './integrations/whatsappAdapter.ts';
import { emitDiagnosticsUpdate, getRealtimeHub, recordLatencyTrace } from './realtime.ts';
import type { AppConfig, OrderRecord } from './types.ts';
import { AppError, generateId } from './utils.ts';

const UNKNOWN = 'Send outcome unknown. Check WhatsApp before sending again.';

export function replyBlockReason(db: DatabaseSync, config: AppConfig, order: OrderRecord): string | null {
  if (order.conversationStatus === 'CLOSED') return 'Conversation closed. A new customer reply can reopen it.';
  if (!order.phone) return 'Invalid or missing phone — manual reply disabled.';
  if (order.confirmationStatus === 'OPTED_OUT') return 'Customer opted out — replies are disabled.';
  if (!order.whatsappOptIn) return 'WhatsApp consent missing — replies are disabled for this customer.';
  if (config.mode === 'demo') return null;
  if (!isMetaWhatsAppConfigured(config) || !config.meta.appSecret) return 'WhatsApp is not configured.';
  if (config.stagingRecipient && order.phone !== config.stagingRecipient && !customerOrder(db,config,order.phone,order.id))
    return 'No verified recipient for this order.';
  if (order.confirmationStatus === 'CANCELLED' && order.conversationStatus !== 'OPEN')
    return 'Replies are disabled for this order or customer.';
  const window = db.prepare(`SELECT inbound_at FROM whatsapp_reply_windows
    WHERE order_id=? AND sender_id=? AND customer_phone=?`).get(order.id, config.meta.phoneNumberId, order.phone);
  if (!window) return 'Waiting for a verified customer message or button tap on this order.';
  const age = Date.now() - Number(window.inbound_at);
  if (!(age >= 0 && age < 86_400_000)) return 'The 24-hour reply window has closed. Wait for a new customer message.';
  return null;
}

// Manual messages have a single sender (the dashboard request), never the reminder worker.
export function recoverOwnerReplies(db: DatabaseSync, config: AppConfig) {
  if (config.mode !== 'live') return;
  const pending = db.prepare(`SELECT id FROM messages WHERE template_name='owner_manual_reply'
    AND delivery_status='QUEUED' AND direction='OUTBOUND'`).all();
  for (const row of pending) {
    handleWhatsAppStatusUpdate(db, config, {messageId: String(row.id), status: 'FAILED', failureReason: UNKNOWN});
  }
}

export async function sendOwnerReply(
  db: DatabaseSync, config: AppConfig, orderId: string,
  input: {text?: unknown; resolveAction?: unknown; requestId?: unknown; clientRequestId?: unknown} | undefined,
  transport: typeof fetch = fetch,
) {
  const totalStart = performance.now();
  const hub = getRealtimeHub(db);
  hub.markActivity();

  const text = typeof input?.text === 'string' ? input.text.trim() : '';
  if (!text || text.length > 4096) throw new AppError(400, 'Enter a reply of 1 to 4096 characters.');
  const rawReqId = input?.clientRequestId ?? input?.requestId;
  const clientRequestId = typeof rawReqId === 'string' && rawReqId.trim() ? rawReqId.trim() : null;
  if (rawReqId !== undefined && (typeof rawReqId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(rawReqId)))
    throw new AppError(400, 'Invalid reply request ID.');
  const messageId = rawReqId ? 'manual_' + rawReqId : generateId('manual');

  const tx1Start = performance.now();
  const initial = runInTransaction(db, () => {
    const {order} = getOrderDetail(db, orderId);
    const reason = replyBlockReason(db, config, order);
    if (reason) throw new AppError(403, reason);
    if (db.prepare(`SELECT 1 FROM messages WHERE id=? OR
        (order_id=? AND template_name='owner_manual_reply' AND delivery_status='QUEUED') LIMIT 1`)
        .get(messageId, orderId)) throw new AppError(409, 'Reply already submitted. Check the conversation.');
    db.prepare(`INSERT INTO messages (id, order_id, direction, channel, template_name, body, delivery_status, created_at)
      VALUES (?, ?, 'OUTBOUND', 'WHATSAPP', 'owner_manual_reply', ?, 'QUEUED', ?)`)
      .run(messageId, orderId, text, getNowIso(db));
    const lastEvent = db.prepare('SELECT MAX(rowid) AS n FROM timeline_events WHERE order_id=?').get(orderId)?.n ?? 0;
    const queuedRow = db.prepare('SELECT * FROM messages WHERE id=?').get(messageId) as unknown as MessageRow;
    return {order, lastEvent, queuedMessage: mapMessageRow(queuedRow)};
  });
  const tx1Ms = performance.now() - tx1Start;

  // Broadcast optimistic QUEUED state immediately to connected SSE clients
  hub.emit('message.created', {
    orderId,
    message: initial.queuedMessage,
    clientRequestId,
  });

  // Do not hold a SQLite transaction across the HTTP call or retry ambiguous responses.
  let externalId: string | undefined;
  let failureReason = UNKNOWN;
  const metaStart = performance.now();
  try {
    const provider = new MetaCloudWhatsAppProvider(config.meta, transport);
    const result = await provider.sendTextMessage({toPhone: initial.order.phone, messageId, text});
    if (result.deliveryStatus === 'SENT' && typeof result.externalMessageId === 'string' && result.externalMessageId.trim()) {
      externalId = result.externalMessageId;
    } else if (result.httpStatus && result.httpStatus >= 400 && result.httpStatus < 500 && result.httpStatus !== 408) {
      const code = Number.isSafeInteger(result.metaErrorCode) ? result.metaErrorCode : 'unknown';
      failureReason = 'Meta rejected this reply (HTTP ' + result.httpStatus + ', Meta code ' + code + ').';
    }
  } catch {
    // Never send credentials, request payloads or raw transport errors to the dashboard.
  }
  const metaRttMs = performance.now() - metaStart;

  const tx2Start = performance.now();
  const finalized = runInTransaction(db, () => {
    if (!externalId) {
      const failed = handleWhatsAppStatusUpdate(db, config, {messageId, status: 'FAILED', failureReason});
      return {order: failed.order, message: failed.message, error: failureReason};
    }
    // A new inbound message, opt-out or failure during the send must stay open for review.
    const newerEvent = db.prepare(`SELECT 1 FROM timeline_events WHERE order_id=? AND rowid>?
      AND event_type NOT IN ('WHATSAPP_STATUS_UPDATED','WHATSAPP_STATUS_STALE_IGNORED') LIMIT 1`)
      .get(orderId, initial.lastEvent);
    db.prepare('UPDATE messages SET external_message_id=? WHERE id=?').run(externalId, messageId);
    const accepted = handleWhatsAppStatusUpdate(db, config, {messageId, status:'SENT'});
    const resolve = input?.resolveAction === true && !newerEvent && accepted.order.needsAction === 1
      && accepted.order.actionReason === initial.order.actionReason && !replyBlockReason(db, config, accepted.order);
    const order = resolve ? resolveOrderAction(db, orderId, 'Owner replied on WhatsApp').order : accepted.order;
    insertTimelineEvent(db, orderId, 'OWNER_REPLIED', 'OPERATOR', 'Meta accepted the manual WhatsApp reply.',
      {messageId, resolveAction: resolve}, getNowIso(db));
    return {order, message: accepted.message};
  });
  const tx2Ms = performance.now() - tx2Start;

  recordLatencyTrace(db, {
    orderId,
    messageId,
    traceType: 'owner_reply_send',
    metaRttMs,
    dbTxMs: tx1Ms + tx2Ms,
    totalLocalMs: performance.now() - totalStart - metaRttMs,
  });

  hub.emit('order.updated', { order: finalized.order });
  emitDiagnosticsUpdate(db);

  return { ...finalized, clientRequestId };
}
