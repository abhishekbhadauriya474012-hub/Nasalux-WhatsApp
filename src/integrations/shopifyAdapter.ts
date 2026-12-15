import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { getNowIso } from '../clockService.ts';
import {
  cancelOrder,
  createOrder,
  insertTimelineEvent,
  type OrderRow,
} from '../orderService.ts';
import type { AppConfig, OrderItem, PaymentMethod } from '../types.ts';
import { AppError } from '../utils.ts';
import {
  persistWebhookReceived,
  updateWebhookStatus,
  verifyTimingSafeBuffer,
} from './webhookPersistence.ts';

export function isShopifyConfigured(config: AppConfig): boolean {
  return Boolean(config.shopify.shopDomain && config.shopify.accessToken);
}

export function verifyShopifyWebhookSignature(
  rawBody: Buffer,
  hmacHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret || !hmacHeader) {
    return false;
  }
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const actual = Buffer.from(hmacHeader.trim(), 'base64');
  return verifyTimingSafeBuffer(expected, actual);
}

interface ShopifyOrderWebhookPayload {
  id?: number | string;
  order_id?: number | string;
  name?: string;
  order_number?: number | string;
  created_at?: string;
  updated_at?: string;
  cancelled_at?: string | null;
  cancel_reason?: string | null;
  financial_status?: string;
  payment_gateway_names?: string[];
  total_price?: string | number;
  phone?: string | null;
  customer?: {
    first_name?: string;
    last_name?: string;
    phone?: string | null;
    email?: string | null;
  };
  shipping_address?: { name?: string; phone?: string | null };
  billing_address?: { name?: string; phone?: string | null };
  line_items?: Array<{ title?: string; quantity?: number; price?: string | number }>;
}

function inferShopifyPaymentMethod(payload: ShopifyOrderWebhookPayload): PaymentMethod {
  const gateways = (payload.payment_gateway_names ?? []).map((g) => g.toLowerCase());
  const isCodGateway = gateways.some(
    (g) => g.includes('cash on delivery') || g === 'cod' || g.includes('cod'),
  );
  if (isCodGateway) return 'COD';

  const fin = (payload.financial_status ?? '').toLowerCase();
  if (fin === 'paid' || fin === 'partially_paid' || fin === 'authorized') {
    return 'PREPAID';
  }
  return 'COD';
}

function extractCustomerName(payload: ShopifyOrderWebhookPayload): string {
  const fromCustomer = [payload.customer?.first_name, payload.customer?.last_name]
    .filter(Boolean)
    .join(' ')
    .trim();
  return (
    fromCustomer ||
    payload.shipping_address?.name?.trim() ||
    payload.billing_address?.name?.trim() ||
    'Shopify Customer'
  );
}

function extractCustomerPhone(payload: ShopifyOrderWebhookPayload): string {
  return (
    payload.phone ||
    payload.customer?.phone ||
    payload.shipping_address?.phone ||
    payload.billing_address?.phone ||
    ''
  ).trim();
}

function extractLineItems(payload: ShopifyOrderWebhookPayload): OrderItem[] {
  const items = (payload.line_items ?? []).map((li) => ({
    title: (li.title ?? 'Shopify Item').trim() || 'Shopify Item',
    qty: Number.isInteger(li.quantity) && (li.quantity ?? 0) > 0 ? Number(li.quantity) : 1,
    priceInr: Number.isFinite(Number(li.price)) ? Number(li.price) : 0,
  }));
  if (items.length === 0) {
    return [{ title: 'Shopify Order Item', qty: 1, priceInr: Number(payload.total_price ?? 0) || 0 }];
  }
  return items;
}

export async function processShopifyWebhook(
  db: DatabaseSync,
  config: AppConfig,
  rawBody: Buffer,
  headers: Record<string, string | undefined>,
): Promise<{
  ok: boolean;
  duplicate: boolean;
  staleIgnored: boolean;
  webhookEventId: string;
  topic: string;
  orderId: string | null;
}> {
  const hmacHeader = headers['x-shopify-hmac-sha256'];
  if (!verifyShopifyWebhookSignature(rawBody, hmacHeader, config.shopify.webhookSecret)) {
    throw new AppError(401, 'Invalid Shopify X-Hub/X-Shopify-Hmac-Sha256 signature');
  }

  const rawText = rawBody.toString('utf8');
  let payload: ShopifyOrderWebhookPayload;
  try {
    payload = JSON.parse(rawText) as ShopifyOrderWebhookPayload;
  } catch {
    throw new AppError(400, 'Invalid JSON webhook payload');
  }

  const topic = (headers['x-shopify-topic'] ?? 'orders/create').toLowerCase().trim();
  const webhookIdHeader = headers['x-shopify-webhook-id']?.trim();
  const eventId =
    webhookIdHeader && webhookIdHeader.length > 0
      ? webhookIdHeader
      : crypto
          .createHash('sha256')
          .update(`${topic}:${rawText}`)
          .digest('hex');

  const occurredAt = payload.updated_at ?? payload.created_at ?? null;
  const receivedAt = getNowIso(db);

  const persisted = persistWebhookReceived(db, {
    provider: 'shopify',
    eventId,
    topic,
    payloadJson: rawText,
    signatureValid: true,
    occurredAt,
    receivedAt,
  });

  if (persisted.duplicate) {
    return {
      ok: true,
      duplicate: true,
      staleIgnored: false,
      webhookEventId: persisted.rowId,
      topic,
      orderId: null,
    };
  }

  let orderId: string | null = null;
  let staleIgnored = false;

  try {
    const shopifyOrderId =
      payload.id != null ? String(payload.id) : '';

    if (topic === 'orders/create') {
      const existing = shopifyOrderId
        ? (db
            .prepare('SELECT id FROM orders WHERE shopify_order_id = ?')
            .get(shopifyOrderId) as { id?: string } | undefined)
        : undefined;

      if (existing?.id) {
        orderId = existing.id;
        updateWebhookStatus(db, persisted.rowId, 'DUPLICATE', getNowIso(db));
        return {
          ok: true,
          duplicate: true,
          staleIgnored: false,
          webhookEventId: persisted.rowId,
          topic,
          orderId,
        };
      }

      const items = extractLineItems(payload);
      const amountInr = Number.isFinite(Number(payload.total_price))
        ? Number(payload.total_price)
        : items.reduce((sum, i) => sum + i.qty * i.priceInr, 0);

      const created = createOrder(
        db,
        {
          orderNumber:
            payload.name?.trim() ||
            (payload.order_number != null ? `#${payload.order_number}` : undefined),
          customerName: extractCustomerName(payload),
          phone: extractCustomerPhone(payload),
          paymentMethod: inferShopifyPaymentMethod(payload),
          amountInr,
          items,
          shopifyOrderId: shopifyOrderId || undefined,
          shopifyUpdatedAt: occurredAt ?? receivedAt,
        },
        config,
      );
      orderId = created.order.id;

      updateWebhookStatus(db, persisted.rowId, 'PROCESSED', getNowIso(db));
      return {
        ok: true,
        duplicate: false,
        staleIgnored: false,
        webhookEventId: persisted.rowId,
        topic,
        orderId,
      };
    }

    const orderRow = shopifyOrderId
      ? (db
          .prepare('SELECT * FROM orders WHERE shopify_order_id = ?')
          .get(shopifyOrderId) as unknown as OrderRow | undefined)
      : undefined;

    if (!orderRow) {
      updateWebhookStatus(
        db,
        persisted.rowId,
        'IGNORED_STALE',
        getNowIso(db),
        `No local order found for shopifyOrderId=${shopifyOrderId}`,
      );
      return {
        ok: true,
        duplicate: false,
        staleIgnored: true,
        webhookEventId: persisted.rowId,
        topic,
        orderId: null,
      };
    }

    orderId = orderRow.id;

    if (topic === 'orders/updated') {
      const incomingMs = occurredAt ? Date.parse(occurredAt) : NaN;
      const storedMs = orderRow.shopify_updated_at ? Date.parse(orderRow.shopify_updated_at) : NaN;

      if (
        Number.isFinite(incomingMs) &&
        Number.isFinite(storedMs) &&
        incomingMs <= storedMs
      ) {
        staleIgnored = true;
        insertTimelineEvent(
          db,
          orderRow.id,
          'SHOPIFY_WEBHOOK_STALE_IGNORED',
          'SYSTEM',
          `Ignored out-of-order Shopify orders/updated (${occurredAt} <= ${orderRow.shopify_updated_at}).`,
          { topic, occurredAt, storedUpdatedAt: orderRow.shopify_updated_at },
          getNowIso(db),
        );
        updateWebhookStatus(db, persisted.rowId, 'IGNORED_STALE', getNowIso(db));
        return {
          ok: true,
          duplicate: false,
          staleIgnored: true,
          webhookEventId: persisted.rowId,
          topic,
          orderId,
        };
      }

      // Preserve terminal decisions on older updates.
      if (
        orderRow.confirmation_status === 'CANCELLED' ||
        orderRow.confirmation_status === 'OPTED_OUT'
      ) {
        if (occurredAt) {
          db.prepare('UPDATE orders SET shopify_updated_at = ? WHERE id = ?').run(
            occurredAt,
            orderRow.id,
          );
        }
        staleIgnored = true;
        insertTimelineEvent(
          db,
          orderRow.id,
          'SHOPIFY_WEBHOOK_STALE_IGNORED',
          'SYSTEM',
          `Shopify orders/updated did not override terminal state (${orderRow.confirmation_status}).`,
          { topic, occurredAt },
          getNowIso(db),
        );
        updateWebhookStatus(db, persisted.rowId, 'IGNORED_STALE', getNowIso(db));
        return {
          ok: true,
          duplicate: false,
          staleIgnored: true,
          webhookEventId: persisted.rowId,
          topic,
          orderId,
        };
      }

      if (payload.cancelled_at) {
        cancelOrder(db, orderRow.id, payload.cancel_reason || 'Cancelled in Shopify');
      }
      if (occurredAt) {
        db.prepare('UPDATE orders SET shopify_updated_at = ? WHERE id = ?').run(
          occurredAt,
          orderRow.id,
        );
      }

      updateWebhookStatus(db, persisted.rowId, 'PROCESSED', getNowIso(db));
      return {
        ok: true,
        duplicate: false,
        staleIgnored: false,
        webhookEventId: persisted.rowId,
        topic,
        orderId,
      };
    }

    if (topic === 'orders/cancelled') {
        if (orderRow.confirmation_status !== 'CANCELLED') {
          cancelOrder(db, orderRow.id, payload.cancel_reason || 'Cancelled via Shopify webhook');
        }
        if (occurredAt) {
          db.prepare('UPDATE orders SET shopify_updated_at = ? WHERE id = ?').run(
            occurredAt,
            orderRow.id,
          );
        }
        updateWebhookStatus(db, persisted.rowId, 'PROCESSED', getNowIso(db));

      return {
        ok: true,
        duplicate: false,
        staleIgnored,
        webhookEventId: persisted.rowId,
        topic,
        orderId,
      };
    }

    updateWebhookStatus(db, persisted.rowId, 'PROCESSED', getNowIso(db));
    return {
      ok: true,
      duplicate: false,
      staleIgnored: false,
      webhookEventId: persisted.rowId,
      topic,
      orderId,
    };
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
}
