import { customerOrder } from './codAccess.ts';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { getNowIso } from '../clockService.ts';
import {
  handleWhatsAppButtonTap,
  handleWhatsAppReply,
  handleWhatsAppStatusUpdate,
  insertTimelineEvent,
  recordReplyWindow,
} from '../orderService.ts';
import { emitDiagnosticsUpdate, getRealtimeHub, recordLatencyTrace } from '../realtime.ts';
import type { AppConfig, DeliveryStatus, OrderRecord } from '../types.ts';
import { AppError, formatInr, normalizePhone } from '../utils.ts';
import {
  persistWebhookReceived,
  updateWebhookStatus,
  verifyTimingSafeBuffer,
} from './webhookPersistence.ts';

export interface WhatsAppSendResult {
  externalMessageId: string;
  deliveryStatus: 'SENT' | 'FAILED';
  failureReason?: string;
  httpStatus?: number;
  metaErrorCode?: number;
}

export interface WhatsAppProvider {
  readonly name: 'SimulatedWhatsAppProvider' | 'MetaCloudWhatsAppProvider';
  sendConfirmationTemplate(params: {
    order: OrderRecord;
    messageId: string;
    attemptNumber: number;
  }): Promise<WhatsAppSendResult>;
  sendTextMessage(params: {
    toPhone: string;
    messageId: string;
    text: string;
  }): Promise<WhatsAppSendResult>;
}

export class SimulatedWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'SimulatedWhatsAppProvider' as const;

  async sendConfirmationTemplate(params: {
    order: OrderRecord;
    messageId: string;
    attemptNumber: number;
  }): Promise<WhatsAppSendResult> {
    return {
      externalMessageId: `wamid.demo.${params.messageId}`,
      deliveryStatus: 'SENT',
    };
  }

  async sendTextMessage(params: {
    toPhone: string;
    messageId: string;
    text: string;
  }): Promise<WhatsAppSendResult> {
    return {
      externalMessageId: `wamid.demo.${params.messageId}`,
      deliveryStatus: 'SENT',
    };
  }
}

export type FetchLike = typeof fetch;

export class MetaCloudWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'MetaCloudWhatsAppProvider' as const;
  private readonly config: AppConfig['meta'];
  private readonly fetchFn: FetchLike;

  constructor(config: AppConfig['meta'], fetchFn: FetchLike = fetch) {
    this.config = config;
    this.fetchFn = fetchFn;
  }

  async sendConfirmationTemplate(params: {
    order: OrderRecord;
    messageId: string;
    attemptNumber: number;
  }): Promise<WhatsAppSendResult> {
    return this.sendOrderTemplate(params, this.config.templateName, true);
  }

  async sendOrderConfirmedTemplate(params: {
    order: OrderRecord;
    messageId: string;
  }): Promise<WhatsAppSendResult> {
    return this.sendOrderTemplate(params, this.config.confirmedTemplateName || 'nasalux_cod_order_confirmed', false);
  }

  private async sendOrderTemplate(
    params: { order: OrderRecord; messageId: string },
    templateName: string,
    includeButtons: boolean,
  ): Promise<WhatsAppSendResult> {
    const { order } = params;
    const to = order.phone.replace(/^\+/, '');
    const productsSummary = order.items.map((it) => `${it.title} x${it.qty}`).join(', ');
    const endpoint = `https://graph.facebook.com/${this.config.apiVersion}/${this.config.phoneNumberId}/messages`;

    const payload = {
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: this.config.templateLanguage },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: order.customerName },
              { type: 'text', text: order.orderNumber },
              { type: 'text', text: productsSummary },
              { type: 'text', text: formatInr(order.amountInr) },
              { type: 'text', text: order.paymentMethod },
            ],
          },
          ...(includeButtons ? [{
            type: 'button',
            sub_type: 'quick_reply',
            index: '0',
            parameters: [{ type: 'payload', payload: `confirm:${order.id}:${order.actionToken}` }],
          },
          {
            type: 'button',
            sub_type: 'quick_reply',
            index: '1',
            parameters: [{ type: 'payload', payload: `help:${order.id}:${order.actionToken}` }],
          }] : []),
        ],
      },
    };

    const res = await this.fetchFn(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${this.config.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const data = (await res.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string; code?: number };
    };

    if (!res.ok) {
      return {
        externalMessageId: `wamid.failed.${params.messageId}`,
        deliveryStatus: 'FAILED',
        httpStatus: res.status,
        metaErrorCode: data?.error?.code,
        failureReason: data?.error?.message ?? `Meta Cloud API HTTP ${res.status}`,
      };
    }

    if (!data.messages?.[0]?.id) {
      throw new Error('Meta acceptance unknown: missing message ID');
    }

    return {
      externalMessageId: data.messages[0].id,
      deliveryStatus: 'SENT',
    };
  }

  async sendTextMessage(params: {
    toPhone: string;
    messageId: string;
    text: string;
  }): Promise<WhatsAppSendResult> {
    const to = params.toPhone.replace(/^\+/, '');
    const endpoint = `https://graph.facebook.com/${this.config.apiVersion}/${this.config.phoneNumberId}/messages`;

    const res = await this.fetchFn(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${this.config.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: params.text },
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string; code?: number };
    };

    if (!res.ok) {
      return {
        externalMessageId: `wamid.failed.${params.messageId}`,
        deliveryStatus: 'FAILED',
        httpStatus: res.status,
        metaErrorCode: data?.error?.code,
        failureReason: data?.error?.message ?? `Meta Cloud API HTTP ${res.status}`,
      };
    }

    if (!data.messages?.[0]?.id) {
      throw new Error('Meta acceptance unknown: missing message ID');
    }

    return {
      externalMessageId: data.messages[0].id,
      deliveryStatus: 'SENT',
    };
  }
}

export function isMetaWhatsAppConfigured(config: AppConfig): boolean {
  return Boolean(config.meta.accessToken && config.meta.phoneNumberId);
}

export function createWhatsAppProvider(
  config: AppConfig,
  fetchFn: FetchLike = fetch,
): WhatsAppProvider {
  if (config.mode !== 'demo' && isMetaWhatsAppConfigured(config)) {
    return new MetaCloudWhatsAppProvider(config.meta, fetchFn);
  }
  return new SimulatedWhatsAppProvider();
}

export function verifyMetaWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!appSecret || !signatureHeader) {
    return false;
  }
  const trimmed = signatureHeader.trim();
  if (!trimmed.startsWith('sha256=')) {
    return false;
  }
  const hex = trimmed.slice('sha256='.length);
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) {
    return false;
  }
  const expected = crypto.createHmac('sha256', appSecret).update(rawBody).digest();
  const actual = Buffer.from(hex, 'hex');
  return verifyTimingSafeBuffer(expected, actual);
}

const DELIVERY_RANK: Record<DeliveryStatus, number> = {
  QUEUED: 0,
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
  FAILED: 2,
};

function parseMetaTimestamp(rawTimestamp: unknown, fallbackIso: string): string {
  const num = Number(rawTimestamp);
  if (Number.isFinite(num) && num > 0) {
    return new Date(num * 1000).toISOString();
  }
  return fallbackIso;
}

function parseButtonPayload(raw: string | undefined): {
  buttonId: 'confirm' | 'help';
  orderId: string;
  actionToken: string;
} | null {
  if (!raw || typeof raw !== 'string') return null;
  const match = /^(confirm|help):([^:]+):([^:]+)$/.exec(raw.trim());
  if (!match) return null;
  return {
    buttonId: match[1] as 'confirm' | 'help',
    orderId: match[2],
    actionToken: match[3],
  };
}

interface MetaWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        metadata?: { phone_number_id?: string };
        statuses?: Array<{
          id?: string;
          status?: string;
          timestamp?: string;
          recipient_id?: string;
          errors?: Array<{ title?: string; message?: string; code?: number }>;
        }>;
        messages?: Array<{
          id?: string;
          from?: string;
          timestamp?: string;
          type?: string;
          context?: { id?: string };
          text?: { body?: string };
          interactive?: {
            type?: string;
            button_reply?: { id?: string; title?: string };
          };
          button?: { payload?: string; text?: string };
        }>;
      };
    }>;
  }>;
}

export async function processMetaWhatsAppWebhook(
  db: DatabaseSync,
  config: AppConfig,
  rawBody: Buffer,
  headers: Record<string, string | undefined>,
): Promise<{
  ok: boolean;
  duplicate: boolean;
  webhookEventId: string;
  processedStatuses: number;
  processedMessages: number;
  staleIgnored: number;
  rejectedActions: number;
}> {
  const signatureHeader = headers['x-hub-signature-256'];
  const signatureValid = verifyMetaWebhookSignature(
    rawBody,
    signatureHeader,
    config.meta.appSecret,
  );
  if (!signatureValid) {
    throw new AppError(401, 'Invalid Meta X-Hub-Signature-256 signature');
  }

  const rawText = rawBody.toString('utf8');
  let payload: MetaWebhookPayload;
  try {
    payload = JSON.parse(rawText) as MetaWebhookPayload;
  } catch {
    throw new AppError(400, 'Invalid JSON webhook payload');
  }

  if (config.stagingRecipient) {
    if (payload.object !== 'whatsapp_business_account') {
      throw new AppError(400, 'Invalid webhook object');
    }
    for (const entry of payload.entry ?? []) {
      entry.changes = (entry.changes ?? []).filter(
        (change) =>
          change.field === 'messages' &&
          change.value?.metadata?.phone_number_id === config.meta.phoneNumberId,
      );
      for (const change of entry.changes) {
        const value = change.value!;
        value.messages = (value.messages ?? []).filter(
          (message) => {
            if(!message.from) return false;
            const from=normalizePhone(message.from);
            if(from===config.stagingRecipient) return true;
              if(message.type==='text') return customerOrder(db,config,from);
              const payload=message.type==='interactive'?message.interactive?.button_reply?.id:
                message.type==='button'?message.button?.payload:undefined;
              const parsed=parseButtonPayload(payload);
              return !!parsed && customerOrder(db,config,from,parsed.orderId);
          },
        );
        value.statuses = (value.statuses ?? []).filter(
            (status) => {
              if(!status.recipient_id) return true;
              const recipient=normalizePhone(status.recipient_id);
              const item=db.prepare(`SELECT o.id,o.phone FROM orders o JOIN messages m ON m.order_id=o.id
                WHERE m.external_message_id=? AND m.direction='OUTBOUND'`).get(status.id??'');
              return item?.phone===recipient && (recipient===config.stagingRecipient ||
                customerOrder(db,config,recipient,String(item.id)));
            },
        );
      }
    }
  }

  const startMono = performance.now();
  const receivedAt = getNowIso(db);
  const edgeTsRaw = headers['x-nasalux-edge-ts']?.trim();
  const edgeTsParsed = edgeTsRaw ? Number(edgeTsRaw) : NaN;
  const edgeQueuedMs = Number.isFinite(edgeTsParsed) && edgeTsParsed > 0 ? edgeTsParsed : null;
  const edgeToLocalMs = edgeQueuedMs !== null ? Math.max(0, Date.now() - edgeQueuedMs) : null;
  const deliveryHeader = headers['x-hub-delivery']?.trim();
  const eventId =
    deliveryHeader && deliveryHeader.length > 0
      ? deliveryHeader
      : crypto.createHash('sha256').update(rawBody).digest('hex');

  const persisted = persistWebhookReceived(db, {
    provider: 'meta_whatsapp',
    eventId,
    topic: payload.object ?? 'whatsapp_business_account',
    payloadJson: config.stagingRecipient ? JSON.stringify(payload) : rawText,
    signatureValid: true,
    occurredAt: edgeQueuedMs !== null ? new Date(edgeQueuedMs).toISOString() : null,
    receivedAt,
  });

  if (persisted.duplicate) {
    return {
      ok: true,
      duplicate: true,
      webhookEventId: persisted.rowId,
      processedStatuses: 0,
      processedMessages: 0,
      staleIgnored: 0,
      rejectedActions: 0,
    };
  }

  let processedStatuses = 0;
  let processedMessages = 0;
  let staleIgnored = 0;
  let rejectedActions = 0;
  let lastOrderId: string | null = null;
  let lastMessageId: string | null = null;
  const errors: string[] = [];

  try {
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        if (!value) continue;

        for (const st of value.statuses ?? []) {
          const wamid = st.id?.trim();
          const rawStatus = st.status?.toLowerCase().trim();
          if (!wamid || !rawStatus) continue;

          const statusMap: Record<string, 'SENT' | 'DELIVERED' | 'READ' | 'FAILED'> = {
            sent: 'SENT',
            delivered: 'DELIVERED',
            read: 'READ',
            failed: 'FAILED',
          };
          const mappedStatus = statusMap[rawStatus];
          if (!mappedStatus) continue;

          const msgRow = db
            .prepare('SELECT id, order_id, delivery_status FROM messages WHERE external_message_id = ? AND direction = \'OUTBOUND\'')
            .get(wamid) as
            | { id: string; order_id: string; delivery_status: DeliveryStatus }
            | undefined;
          if (!msgRow) continue;

          const currentStatus = msgRow.delivery_status;
          const isDowngrade =
            currentStatus === 'READ' && mappedStatus !== 'READ'
              ? true
              : mappedStatus !== 'FAILED' &&
                currentStatus !== 'FAILED' &&
                DELIVERY_RANK[mappedStatus] < DELIVERY_RANK[currentStatus];

          if (isDowngrade) {
            staleIgnored += 1;
            insertTimelineEvent(
              db,
              msgRow.order_id,
              'WHATSAPP_STATUS_STALE_IGNORED',
              'SYSTEM',
              `Ignored out-of-order Meta status "${mappedStatus}" for ${wamid} (already "${currentStatus}").`,
              { wamid, currentStatus, incomingStatus: mappedStatus },
              receivedAt,
            );
            continue;
          }

          const failureReason =
            mappedStatus === 'FAILED'
              ? st.errors?.[0]?.message || st.errors?.[0]?.title || 'Meta delivery failed'
              : undefined;

          handleWhatsAppStatusUpdate(db, config, {
            messageId: msgRow.id,
            status: mappedStatus,
            failureReason,
            occurredAt: parseMetaTimestamp(st.timestamp, receivedAt),
          });
          lastOrderId = msgRow.order_id;
          lastMessageId = msgRow.id;
          processedStatuses += 1;
        }

        for (const msg of value.messages ?? []) {
          if (!msg.from) continue;
          const fromPhone = normalizePhone(msg.from);
          const externalId = msg.id?.trim() || undefined;
          // A retry can arrive in a different webhook batch with a different event hash.
          if (externalId && db.prepare(`SELECT 1 FROM messages WHERE external_message_id=?
            UNION ALL SELECT 1 FROM whatsapp_inbox WHERE external_id=? LIMIT 1`).get(externalId, externalId)) continue;
          const senderId = value.metadata?.phone_number_id;
          if (senderId && config.meta.phoneNumberId && senderId !== config.meta.phoneNumberId) continue;
          const timestamp = Number(msg.timestamp) * 1000;
          const source = {
            externalId,
            senderId: senderId === config.meta.phoneNumberId ? senderId : undefined,
            inboundAt: Number.isSafeInteger(timestamp) && timestamp > 0 ? Math.min(timestamp, Date.now()) : undefined,
          };

          const buttonRaw =
            msg.type === 'interactive'
              ? msg.interactive?.button_reply?.id
              : msg.type === 'button'
                ? msg.button?.payload
                : undefined;

          if (msg.type === 'interactive' || msg.type === 'button') {
            const parsedBtn = parseButtonPayload(buttonRaw);
            if (!parsedBtn) {
              rejectedActions += 1;
              errors.push(`Unrecognized button payload "${String(buttonRaw)}" from ${fromPhone}`);
              continue;
            }

            try {
              const tap = handleWhatsAppButtonTap(
                db,
                {
                  orderId: parsedBtn.orderId,
                  buttonId: parsedBtn.buttonId,
                  actionToken: parsedBtn.actionToken,
                  fromPhone,
                },
                config,
              );
              if (externalId && tap.message && (!tap.idempotent || parsedBtn.buttonId === 'help')) {
                db.prepare('UPDATE messages SET external_message_id=? WHERE id=?').run(externalId, tap.message.id);
              }
              recordReplyWindow(db, tap.order.id, fromPhone, source);
              lastOrderId = tap.order.id;
              lastMessageId = tap.message?.id ?? null;
              processedMessages += 1;
            } catch (err) {
              rejectedActions += 1;
              errors.push(err instanceof Error ? err.message : String(err));
            }
            continue;
          }

          if (msg.type === 'text' && msg.text?.body) {
            const quotedId = msg.context?.id;
            const ref = quotedId ? db.prepare(`SELECT m.id FROM messages m JOIN orders o ON o.id=m.order_id
              WHERE m.external_message_id=? AND o.phone=?`).get(quotedId, fromPhone) : undefined;

            try {
              await handleWhatsAppReply(db, config, {
                fromPhone,
                text: msg.text.body,
                replyToMessageId: ref ? String(ref.id) : undefined,
              }, {}, {...source, unknownQuote: Boolean(quotedId && !ref)});
              processedMessages += 1;
            } catch (err) {
              rejectedActions += 1;
              errors.push(err instanceof Error ? err.message : String(err));
            }
          }
        }
      }
    }

    const finalStatus =
      staleIgnored > 0 && processedStatuses === 0 && processedMessages === 0
        ? 'IGNORED_STALE'
        : 'PROCESSED';

    updateWebhookStatus(
      db,
      persisted.rowId,
      finalStatus,
      getNowIso(db),
      errors.length > 0 ? errors.join('; ') : null,
    );

    const hub = getRealtimeHub(db);
    hub.queue.lastWebhookReceivedAt = receivedAt;
    hub.markActivity();
    if (processedStatuses > 0 || processedMessages > 0 || edgeToLocalMs !== null) {
      const totalLocalMs = Math.round((performance.now() - startMono) * 100) / 100;
      recordLatencyTrace(db, {
        orderId: lastOrderId,
        messageId: lastMessageId,
        traceType: 'webhook_process',
        edgeToLocalMs,
        totalLocalMs,
      });
      emitDiagnosticsUpdate(db);
    }
  } catch (err) {
    updateWebhookStatus(
      db,
      persisted.rowId,
      'FAILED',
      getNowIso(db),
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }

  return {
    ok: true,
    duplicate: false,
    webhookEventId: persisted.rowId,
    processedStatuses,
    processedMessages,
    staleIgnored,
    rejectedActions,
  };
}
