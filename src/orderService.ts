import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createOwnerAlertAndNotify } from './alertService.ts';
import { getNowDate, getNowIso, getTimingSettings } from './clockService.ts';
import { loadConfig } from './config.ts';
import { customerOrder, canAcknowledge } from './integrations/codAccess.ts';
import { runInTransaction } from './db.ts';
import { emitDiagnosticsUpdate, getRealtimeHub, recordLatencyTrace } from './realtime.ts';
import {
  analyzeCustomerReply,
  getHermesSettings,
  type HermesRunners,
} from './integrations/hermesService.ts';
import type {
  AppConfig,
  ConfirmationSource,
  ConfirmationStatus,
  CreateOrderInput,
  DeliveryStatus,
  HermesAnalysis,
  MessageRecord,
  OrderItem,
  OrderRecord,
  OwnerAlertRecord,
  PaymentMethod,
  QueueCounts,
  QueueName,
  TimelineEventRecord,
  VisibilityState,
  WhatsAppButton,
  WhatsAppButtonTapInput,
  WhatsAppReplyInput,
  WhatsAppStatusInput,
} from './types.ts';
import { AppError, formatInr, formatIstTimestamp, generateId, generateToken, normalizePhone } from './utils.ts';

export interface OrderRow {
  id: string;
  order_number: string;
  customer_name: string;
  phone: string;
  payment_method: PaymentMethod;
  amount_inr: number;
  items_json: string;
  confirmation_status: ConfirmationStatus;
  conversation_status: 'OPEN' | 'CLOSED' | null;
  needs_action: 0 | 1;
  action_reason: string | null;
  confirmation_source: ConfirmationSource;
  confirmation_note: string | null;
  attempts_count: number;
  action_token: string;
  reminders_stopped: 0 | 1;
  whatsapp_opt_in: 0 | 1;
  next_reminder_at: string | null;
  shopify_order_id: string | null;
  shopify_updated_at: string | null;
  visibility_state: VisibilityState | null;
  shopify_fulfillment_status: string | null;
  skip_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface MessageRow {
  id: string;
  order_id: string;
  direction: 'OUTBOUND' | 'INBOUND';
  channel: 'WHATSAPP';
  template_name: string | null;
  body: string;
  buttons_json: string;
  action_token: string | null;
  delivery_status: DeliveryStatus;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
  failure_reason: string | null;
  external_message_id: string | null;
  hermes_json: string | null;
  created_at: string;
}

interface TimelineRow {
  id: string;
  order_id: string;
  event_type: string;
  actor: string;
  summary: string;
  details_json: string | null;
  created_at: string;
}

export interface OutboundSummary {
  delivery_status: DeliveryStatus;
  read_at: string | null;
}

const VISIBILITY_STATUS_LABELS: Record<VisibilityState, string> = {
  AWAITING_CONFIRMATION: 'Awaiting Confirmation',
  NEEDS_ACTION: 'Needs Action',
  ON_HOLD: 'On Hold',
  CONFIRMED: 'Confirmed',
  CUSTOMER_SUPPORT: 'Customer Support',
  AUTOMATION_OFF: 'Automation Off',
  CANCELLED: 'Cancelled',
  PREPAID: 'Prepaid',
  OPTED_OUT: 'Opted Out',
};

export function computeVisibilityState(row: Pick<OrderRow, 'confirmation_status' | 'conversation_status' | 'needs_action' | 'visibility_state'>): VisibilityState {
  if (row.visibility_state === 'PREPAID') return 'PREPAID';
  if (row.confirmation_status === 'CANCELLED' || row.visibility_state === 'CANCELLED') return 'CANCELLED';
  if (row.confirmation_status === 'OPTED_OUT' || row.visibility_state === 'OPTED_OUT') return 'OPTED_OUT';
  if (row.confirmation_status === 'CUSTOMER_CONFIRMED') return 'CONFIRMED';
  if (row.conversation_status === 'OPEN') return 'CUSTOMER_SUPPORT';
  if (row.needs_action === 1) return 'NEEDS_ACTION';
  if (row.visibility_state === 'AUTOMATION_OFF') return 'AUTOMATION_OFF';
  if (row.confirmation_status === 'ON_HOLD') return 'ON_HOLD';
  return 'AWAITING_CONFIRMATION';
}

export function mapOrderRow(
  row: OrderRow,
  latestOutbound?: OutboundSummary | null,
  effectiveNowIso?: string,
  latestHermesAnalysis?: HermesAnalysis | null,
): OrderRecord {
  const visibilityState = computeVisibilityState(row);
  const statusLabel = VISIBILITY_STATUS_LABELS[visibilityState];
  const lastDeliveryStatus: DeliveryStatus | 'NONE' = latestOutbound?.delivery_status ?? 'NONE';
  const lastReadStatusText: 'Read' | 'Read status unknown' | 'N/A' = !latestOutbound
    ? 'N/A'
    : latestOutbound.delivery_status === 'READ' || latestOutbound.read_at != null
      ? 'Read'
      : 'Read status unknown';

  let nextActionLabel = 'Owner Action Needed';
  if (visibilityState === 'PREPAID') {
    nextActionLabel = 'Prepaid — automation stopped';
  } else if (visibilityState === 'CANCELLED') {
    nextActionLabel = 'Completed';
  } else if (visibilityState === 'AUTOMATION_OFF') {
    nextActionLabel = row.skip_reason || 'Automation OFF';
  } else if (row.conversation_status === 'OPEN' && row.needs_action) {
    nextActionLabel = 'Reply to customer';
  } else if (row.conversation_status === 'CLOSED' && row.confirmation_status === 'ON_HOLD' && !row.needs_action) {
    nextActionLabel = 'Chat closed, order on hold';
  } else if (row.confirmation_status === 'CUSTOMER_CONFIRMED' && !row.needs_action) {
    nextActionLabel = 'Confirmed';
  } else if (visibilityState === 'ON_HOLD' && row.shopify_fulfillment_status === 'ON_HOLD') {
    nextActionLabel = 'Shopify ON_HOLD — waiting for release';
  } else if (
    row.needs_action === 1 ||
    row.confirmation_status === 'ON_HOLD' ||
    row.confirmation_status === 'OPTED_OUT'
  ) {
    nextActionLabel = 'Owner Action Needed';
  } else if (row.confirmation_status === 'AWAITING_CONFIRMATION' && row.reminders_stopped === 1) {
    nextActionLabel = row.attempts_count >= 3 ? 'Awaiting customer reply' : 'Paused';
  } else if (row.confirmation_status === 'AWAITING_CONFIRMATION') {
    if (row.attempts_count <= 0) {
      nextActionLabel = 'Send Initial Prompt';
    } else if (row.attempts_count === 1) {
      nextActionLabel = 'Send Reminder 2';
    } else if (row.attempts_count === 2) {
      nextActionLabel = 'Send Final Reminder';
    } else {
      nextActionLabel = 'Awaiting customer reply';
    }
  }

  const nextActionAt =
    row.confirmation_status === 'AWAITING_CONFIRMATION' && row.reminders_stopped === 0 && row.attempts_count < 3
      ? row.next_reminder_at
      : null;
  const nextActionTimeIst = nextActionAt ? formatIstTimestamp(new Date(nextActionAt)) : null;
  const isOverdue = Boolean(
    nextActionAt && effectiveNowIso && nextActionAt <= effectiveNowIso,
  );
  const shopifyOrderUrl = `https://admin.shopify.com/store/nasalux/orders?query=${encodeURIComponent(row.order_number)}`;

  let confirmationBadge: OrderRecord['confirmationBadge'] = null;
  if (row.confirmation_status === 'CUSTOMER_CONFIRMED') {
    if (row.confirmation_source === 'WHATSAPP') {
      confirmationBadge = row.confirmation_note === CHAT_CONFIRM_NOTE ? 'Chat Confirmed (Manual)' : 'WhatsApp Confirmed';
    } else if (row.confirmation_source === 'PHONE_MANUAL') {
      confirmationBadge = 'Phone Confirmed (Manual)';
    }
  }

  return {
    id: row.id,
    orderNumber: row.order_number,
    customerName: row.customer_name,
    phone: row.phone,
    paymentMethod: row.payment_method,
    amountInr: row.amount_inr,
    items: JSON.parse(row.items_json) as OrderItem[],
    confirmationStatus: row.confirmation_status,
    conversationStatus: row.conversation_status ?? null,
    needsAction: row.needs_action,
    actionReason: row.action_reason,
    confirmationSource: row.confirmation_source,
    confirmationNote: row.confirmation_note,
    attemptsCount: row.attempts_count,
    actionToken: row.action_token,
    remindersStopped: row.reminders_stopped,
    whatsappOptIn: row.whatsapp_opt_in === 1,
    nextReminderAt: row.next_reminder_at,
    shopifyOrderId: row.shopify_order_id ?? null,
    shopifyUpdatedAt: row.shopify_updated_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastDeliveryStatus,
    lastReadStatusText,
    nextActionLabel,
    nextActionAt,
    nextActionTimeIst,
    isOverdue,
    shopifyOrderUrl,
    confirmationBadge,
    visibilityState,
    statusLabel,
    shopifyFulfillmentStatus: row.shopify_fulfillment_status ?? null,
    skipReason: row.skip_reason ?? null,
    latestHermesAnalysis: latestHermesAnalysis ?? null,
  };
}

export function enrichOrderRow(db: DatabaseSync, row: OrderRow): OrderRecord {
  const latestOutbound = db
    .prepare(
      `SELECT delivery_status, read_at
       FROM messages
       WHERE order_id = ? AND direction = 'OUTBOUND'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(row.id) as unknown as OutboundSummary | undefined;
  const latestHermesRow = db
    .prepare(
      `SELECT hermes_json
       FROM messages
       WHERE order_id = ? AND hermes_json IS NOT NULL
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(row.id) as { hermes_json?: string | null } | undefined;
  let latestHermes: HermesAnalysis | null = null;
  if (latestHermesRow?.hermes_json) {
    try {
      latestHermes = JSON.parse(latestHermesRow.hermes_json) as HermesAnalysis;
    } catch {
      latestHermes = null;
    }
  }
  return mapOrderRow(row, latestOutbound ?? null, getNowIso(db), latestHermes);
}

export function enrichOrderById(db: DatabaseSync, orderId: string): OrderRecord {
  return enrichOrderRow(db, getOrderRowOrThrow(db, orderId));
}

export function mapMessageRow(row: MessageRow): MessageRecord {
  const deliveryStatus = row.delivery_status ?? 'SENT';
  const readStatusText =
    deliveryStatus === 'READ' || row.read_at != null ? 'Read' : 'Read status unknown';
  let hermesAnalysis: HermesAnalysis | null = null;
  if (row.hermes_json) {
    try {
      hermesAnalysis = JSON.parse(row.hermes_json) as HermesAnalysis;
    } catch {
      hermesAnalysis = null;
    }
  }

  return {
    id: row.id,
    orderId: row.order_id,
    direction: row.direction,
    channel: row.channel,
    templateName: row.template_name,
    body: row.body,
    buttons: JSON.parse(row.buttons_json) as WhatsAppButton[],
    actionToken: row.action_token,
    deliveryStatus,
    readStatusText,
    sentAt: row.sent_at,
    deliveredAt: row.delivered_at,
    readAt: row.read_at,
    failedAt: row.failed_at,
    failureReason: row.failure_reason,
    externalMessageId: row.external_message_id,
    hermesAnalysis,
    createdAt: row.created_at,
  };
}

function mapTimelineRow(row: TimelineRow): TimelineEventRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    eventType: row.event_type,
    actor: row.actor,
    summary: row.summary,
    details: row.details_json ? (JSON.parse(row.details_json) as Record<string, unknown>) : null,
    createdAt: row.created_at,
  };
}

export function getOrderRowOrThrow(db: DatabaseSync, orderId: string): OrderRow {
  const row = db
    .prepare('SELECT * FROM orders WHERE id = ?')
    .get(orderId) as unknown as OrderRow | undefined;
  if (!row) {
    throw new AppError(404, `Order "${orderId}" not found`);
  }
  return row;
}

export function insertTimelineEvent(
  db: DatabaseSync,
  orderId: string,
  eventType: string,
  actor: string,
  summary: string,
  details: Record<string, unknown> | null,
  createdAt: string,
): TimelineEventRecord {
  const id = generateId('evt');
  const detailsJson = details ? JSON.stringify(details) : null;
  db.prepare(
    `INSERT INTO timeline_events (id, order_id, event_type, actor, summary, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, orderId, eventType, actor, summary, detailsJson, createdAt);

  return {
    id,
    orderId,
    eventType,
    actor,
    summary,
    details,
    createdAt,
  };
}

export function buildConfirmationButtons(orderId: string, actionToken: string): WhatsAppButton[] {
  return [
    {
      id: 'confirm',
      label: 'Confirm order',
      payload: `confirm:${orderId}:${actionToken}`,
    },
    {
      id: 'help',
      label: 'Need help',
      payload: `help:${orderId}:${actionToken}`,
    },
  ];
}

export function buildConfirmationMessageBody(params: {
  orderNumber: string;
  customerName: string;
  items: OrderItem[];
  amountInr: number;
  paymentMethod: PaymentMethod;
  attemptNumber?: number;
}): string {
  const productLines = params.items
    .map((item) => `• ${item.title} × ${item.qty} (${formatInr(item.priceInr)})`)
    .join('\n');
  const paymentLabel =
    params.paymentMethod === 'COD' ? 'Cash on Delivery (COD)' : 'Prepaid (Paid Online)';

  const attempt = params.attemptNumber ?? 1;
  const greeting =
    attempt === 1
      ? `Hi ${params.customerName}, thank you for shopping with Nasalux!`
      : attempt === 2
        ? `Hi ${params.customerName}, quick reminder to confirm your Nasalux order:`
        : `Hi ${params.customerName}, final reminder to confirm your Nasalux order:`;

  return [
    greeting,
    `Order: ${params.orderNumber}`,
    `Items:\n${productLines}`,
    `Total Amount: ${formatInr(params.amountInr)}`,
    `Payment Method: ${paymentLabel}`,
    'Please confirm your order below or select Need Help.',
  ].join('\n\n');
}

function generateNextOrderNumber(db: DatabaseSync): string {
  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM orders').get() as { cnt: number };
  const candidateNum = 1001 + (countRow?.cnt ?? 0);
  for (let i = 0; i < 10; i++) {
    const candidate = `#NLX-${candidateNum + i}`;
    const exists = db.prepare('SELECT 1 FROM orders WHERE order_number = ?').get(candidate);
    if (!exists) {
      return candidate;
    }
  }
  return `#NLX-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

export function addMinutesIso(baseDate: Date, minutes: number): string {
  return new Date(baseDate.getTime() + minutes * 60_000).toISOString();
}

function validateAndNormalizeOrderInput(input: CreateOrderInput): {
  orderNumber?: string;
  customerName: string;
  phone: string;
  hasPhone: boolean;
  paymentMethod: PaymentMethod;
  amountInr: number;
  items: OrderItem[];
  whatsappOptIn: boolean;
  simulateFailureOnSend: boolean;
  shopifyOrderId: string | null;
  shopifyUpdatedAt: string | null;
} {
  if (!input || typeof input !== 'object') {
    throw new AppError(400, 'Request body is required');
  }

  const customerName = typeof input.customerName === 'string' ? input.customerName.trim() : '';
  if (!customerName) {
    throw new AppError(400, 'customerName is required');
  }

  const rawPhone = typeof input.phone === 'string' ? input.phone.trim() : '';
  const hasPhone = rawPhone.length > 0;
  const phone = hasPhone ? normalizePhone(rawPhone) : '';

  if (input.paymentMethod !== 'PREPAID' && input.paymentMethod !== 'COD') {
    throw new AppError(400, 'paymentMethod must be PREPAID or COD');
  }

  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new AppError(400, 'items must be a non-empty array');
  }

  const items: OrderItem[] = input.items.map((item, idx) => {
    const title = typeof item?.title === 'string' ? item.title.trim() : '';
    const qty = Number(item?.qty);
    const priceInr = Number(item?.priceInr);
    if (!title) {
      throw new AppError(400, `items[${idx}].title is required`);
    }
    if (!Number.isInteger(qty) || qty <= 0) {
      throw new AppError(400, `items[${idx}].qty must be a positive integer`);
    }
    if (!Number.isFinite(priceInr) || priceInr < 0) {
      throw new AppError(400, `items[${idx}].priceInr must be a non-negative number`);
    }
    return { title, qty, priceInr };
  });

  const computedTotal = items.reduce((sum, item) => sum + item.qty * item.priceInr, 0);
  const rawAmount =
    input.amountInr === undefined || input.amountInr === null ? computedTotal : Number(input.amountInr);
  if (!Number.isFinite(rawAmount) || rawAmount < 0) {
    throw new AppError(400, 'amountInr must be a non-negative number');
  }

  const orderNumber =
    typeof input.orderNumber === 'string' && input.orderNumber.trim().length > 0
      ? input.orderNumber.trim()
      : undefined;

  return {
    orderNumber,
    customerName,
    phone,
    hasPhone,
    paymentMethod: input.paymentMethod,
    amountInr: rawAmount,
    items,
    whatsappOptIn: input.whatsappOptIn !== false,
    simulateFailureOnSend: input.simulateFailureOnSend === true,
    shopifyOrderId:
      typeof input.shopifyOrderId === 'string' && input.shopifyOrderId.trim()
        ? input.shopifyOrderId.trim()
        : null,
    shopifyUpdatedAt:
      typeof input.shopifyUpdatedAt === 'string' && input.shopifyUpdatedAt.trim()
        ? input.shopifyUpdatedAt.trim()
        : null,
  };
}

export function createOrder(
  db: DatabaseSync,
  rawInput: CreateOrderInput,
  config: AppConfig = loadConfig(),
): { order: OrderRecord; message: MessageRecord | null; alert: OwnerAlertRecord | null } {
  const input = validateAndNormalizeOrderInput(rawInput);
  if (config.stagingRecipient && input.phone !== config.stagingRecipient) {
    throw new AppError(403, 'Recipient is outside the staging allowlist');
  }

  const result = runInTransaction(db, () => {
    const orderNumber = input.orderNumber ?? generateNextOrderNumber(db);
    const existingNumber = db.prepare('SELECT 1 FROM orders WHERE order_number = ?').get(orderNumber);
    if (existingNumber) {
      throw new AppError(409, `Order number "${orderNumber}" already exists`);
    }

    const orderId = generateId('ord');
    const actionToken = generateToken();
    const nowDate = getNowDate(db);
    const now = nowDate.toISOString();
    const timings = getTimingSettings(db, config.defaultTimings);

    // Old SQLite files require BLOCKED on insert. Leave historical rows untouched.
    const legacyColumn = db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name='dispatch_status'").get();
    const extraColumn = legacyColumn ? ', dispatch_status' : '';
    const extraValue = legacyColumn ? ", 'BLOCKED'" : '';

    // Case 1: Missing phone or missing WhatsApp opt-in -> ON_HOLD, 0 WhatsApp messages, 1 owner alert
    if (!input.hasPhone || !input.whatsappOptIn) {
      const actionReason = !input.hasPhone
        ? 'Missing customer phone number'
        : 'Customer has not opted in to WhatsApp messages';
      const alertType = !input.hasPhone ? 'MISSING_PHONE' : 'NO_WHATSAPP_OPT_IN';
      const alertTitle = !input.hasPhone
        ? 'Missing customer phone number'
        : 'WhatsApp permission missing (no opt-in)';

      db.prepare(
        `INSERT INTO orders (
          id, order_number, customer_name, phone, payment_method, amount_inr, items_json,
          confirmation_status, needs_action, action_reason,
          confirmation_source, confirmation_note, attempts_count, action_token,
          reminders_stopped, whatsapp_opt_in, next_reminder_at,
          shopify_order_id, shopify_updated_at,
          visibility_state, skip_reason,
          created_at, updated_at${extraColumn}
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${extraValue})`,
      ).run(
        orderId,
        orderNumber,
        input.customerName,
        input.phone,
        input.paymentMethod,
        input.amountInr,
        JSON.stringify(input.items),
        'ON_HOLD',
        1,
        actionReason,
        null,
        null,
        0,
        actionToken,
        1,
        input.whatsappOptIn ? 1 : 0,
        null,
        input.shopifyOrderId,
        input.shopifyUpdatedAt,
        'NEEDS_ACTION',
        actionReason,
        now,
        now,
      );

      insertTimelineEvent(
        db,
        orderId,
        'ORDER_CREATED',
        'SYSTEM',
        `Created ${input.paymentMethod} order ${orderNumber} for ${input.customerName} (${formatInr(input.amountInr)}).`,
        { paymentMethod: input.paymentMethod, amountInr: input.amountInr, hasPhone: input.hasPhone, whatsappOptIn: input.whatsappOptIn },
        now,
      );

      insertTimelineEvent(
        db,
        orderId,
        'ORDER_NEEDS_ACTION',
        'SYSTEM',
        `${actionReason}. Sent 0 WhatsApp messages; placed ON_HOLD for manual follow-up.`,
        { actionReason },
        now,
      );

      const order = enrichOrderById(db, orderId);
      const { alert } = createOwnerAlertAndNotify(db, config, now, {
        order,
        alertType,
        title: alertTitle,
        message: `${actionReason}. Automated WhatsApp messages were not sent (0/3).`,
        lastDeliveryStatus: 'NOT_SENT (0 messages sent)',
      });

      return {
        order,
        message: null,
        alert,
      };
    }

    // Case 2: Normal send or simulated send failure
    const sendFailed = input.simulateFailureOnSend;
    const confirmationStatus: ConfirmationStatus = sendFailed ? 'ON_HOLD' : 'AWAITING_CONFIRMATION';
    const visibilityState: VisibilityState = sendFailed ? 'NEEDS_ACTION' : 'AWAITING_CONFIRMATION';
    const needsAction: 0 | 1 = sendFailed ? 1 : 0;
    const actionReason = sendFailed ? 'WhatsApp delivery failed: Simulated WhatsApp send failure' : null;
    const remindersStopped: 0 | 1 = sendFailed ? 1 : 0;
    const nextReminderAt = sendFailed ? null : addMinutesIso(nowDate, timings.reminder1DelayMinutes);

    db.prepare(
      `INSERT INTO orders (
        id, order_number, customer_name, phone, payment_method, amount_inr, items_json,
        confirmation_status, needs_action, action_reason,
        confirmation_source, confirmation_note, attempts_count, action_token,
        reminders_stopped, whatsapp_opt_in, next_reminder_at,
        shopify_order_id, shopify_updated_at,
        visibility_state, skip_reason,
        created_at, updated_at${extraColumn}
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${extraValue})`,
    ).run(
      orderId,
      orderNumber,
      input.customerName,
      input.phone,
      input.paymentMethod,
      input.amountInr,
      JSON.stringify(input.items),
      confirmationStatus,
      needsAction,
      actionReason,
      null,
      null,
      1,
      actionToken,
      remindersStopped,
      1,
      nextReminderAt,
      input.shopifyOrderId,
      input.shopifyUpdatedAt,
      visibilityState,
      actionReason,
      now,
      now,
    );

    const buttons = buildConfirmationButtons(orderId, actionToken);
    const body = buildConfirmationMessageBody({
      orderNumber,
      customerName: input.customerName,
      items: input.items,
      amountInr: input.amountInr,
      paymentMethod: input.paymentMethod,
      attemptNumber: 1,
    });

    const msgId = generateId('msg');
    const staged = Boolean(config.stagingRecipient);
    const externalMessageId = staged ? null : `wamid.demo.${msgId}`;
    const deliveryStatus: DeliveryStatus = sendFailed ? 'FAILED' : staged ? 'QUEUED' : 'SENT';
    const sentAt = sendFailed || staged ? null : now;
    const failedAt = sendFailed ? now : null;
    const failureReason = sendFailed ? 'Simulated WhatsApp send failure' : null;

    db.prepare(
      `INSERT INTO messages (
        id, order_id, direction, channel, template_name, body, buttons_json, action_token,
        delivery_status, sent_at, delivered_at, read_at, failed_at, failure_reason, external_message_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      msgId,
      orderId,
      'OUTBOUND',
      'WHATSAPP',
      'order_confirmation_v1',
      body,
      JSON.stringify(buttons),
      actionToken,
      deliveryStatus,
      sentAt,
      null,
      null,
      failedAt,
      failureReason,
      externalMessageId,
      now,
    );

    insertTimelineEvent(
      db,
      orderId,
      'ORDER_CREATED',
      'SYSTEM',
      `Created ${input.paymentMethod} order ${orderNumber} for ${input.customerName} (${formatInr(input.amountInr)}).`,
      { paymentMethod: input.paymentMethod, amountInr: input.amountInr },
      now,
    );

    insertTimelineEvent(
      db,
      orderId,
      sendFailed ? 'WHATSAPP_DELIVERY_FAILED' : staged ? 'WHATSAPP_QUEUED' : 'WHATSAPP_CONFIRMATION_SENT',
      'SYSTEM',
      sendFailed
        ? `Initial WhatsApp confirmation message (attempt 1/3) to ${input.phone} failed: ${failureReason}.`
        : staged
          ? 'Queued initial WhatsApp confirmation for Meta.'
          : `Sent initial WhatsApp confirmation message (attempt 1/3) to ${input.phone}.`,
      { messageId: msgId, attempt: 1, deliveryStatus, nextReminderAt },
      now,
    );

    const order = enrichOrderById(db, orderId);
    const msgRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(msgId) as unknown as MessageRow;
    let alert: OwnerAlertRecord | null = null;

    if (sendFailed) {
      alert = createOwnerAlertAndNotify(db, config, now, {
        order,
        alertType: 'DELIVERY_FAILED',
        title: 'WhatsApp delivery failed on initial message',
        message: `Initial confirmation message failed (${failureReason}). Reminders paused and order placed ON_HOLD.`,
      }).alert;
    }

    return {
      order,
      message: mapMessageRow(msgRow),
      alert,
    };
  });

  const hub = getRealtimeHub(db);
  hub.markActivity();
  hub.emit('order.updated', { order: result.order });
  if (result.message) {
    hub.emit('message.created', { orderId: result.order.id, message: result.message });
    if (result.message.deliveryStatus === 'QUEUED') {
      hub.requestFlush();
    }
  }
  return result;
}

const VALID_QUEUES: ReadonlySet<QueueName> = new Set([
  'awaiting',
  'needs_action',
  'confirmed',
  'on_hold',
  'customer_support',
  'all',
]);

export function getQueueCounts(db: DatabaseSync): QueueCounts {
  const row = db
    .prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN confirmation_status = 'AWAITING_CONFIRMATION' AND COALESCE(visibility_state, 'AWAITING_CONFIRMATION') = 'AWAITING_CONFIRMATION' THEN 1 ELSE 0 END), 0) AS awaiting,
        COALESCE(SUM(CASE WHEN needs_action = 1 AND COALESCE(visibility_state, '') != 'CUSTOMER_SUPPORT' AND COALESCE(conversation_status, '') != 'OPEN' THEN 1 ELSE 0 END), 0) AS needs_action,
        COALESCE(SUM(CASE WHEN confirmation_status = 'CUSTOMER_CONFIRMED' THEN 1 ELSE 0 END), 0) AS confirmed,
        COALESCE(SUM(CASE WHEN confirmation_status = 'ON_HOLD' AND needs_action = 0 AND COALESCE(conversation_status, '') != 'OPEN' AND COALESCE(visibility_state, 'ON_HOLD') = 'ON_HOLD' THEN 1 ELSE 0 END), 0) AS on_hold,
        COALESCE(SUM(CASE WHEN conversation_status = 'OPEN' THEN 1 ELSE 0 END), 0) AS customer_support,
        COUNT(*) AS all_count
      FROM orders`,
    )
    .get() as {
    awaiting: number;
    needs_action: number;
    confirmed: number;
    on_hold: number;
    customer_support: number;
    all_count: number;
  };

  return {
    awaiting: Number(row.awaiting ?? 0),
    needs_action: Number(row.needs_action ?? 0),
    confirmed: Number(row.confirmed ?? 0),
    on_hold: Number(row.on_hold ?? 0),
    customer_support: Number(row.customer_support ?? 0),
    all: Number(row.all_count ?? 0),
  };
}

export function listOrders(
  db: DatabaseSync,
  options: { queue?: string; q?: string } = {},
): { orders: OrderRecord[]; counts: QueueCounts; queue: QueueName; query: string } {
  const rawQueue = (options.queue ?? 'all').trim() || 'all';
  if (!VALID_QUEUES.has(rawQueue as QueueName)) {
    throw new AppError(
      400,
      `Invalid queue "${rawQueue}". Expected one of: awaiting, needs_action, confirmed, on_hold, customer_support, all`,
    );
  }
  const queue = rawQueue as QueueName;
  const query = (options.q ?? '').trim();

  const clauses: string[] = [];
  const params: string[] = [];

  if (queue === 'awaiting') {
    clauses.push(`confirmation_status = 'AWAITING_CONFIRMATION' AND COALESCE(visibility_state, 'AWAITING_CONFIRMATION') = 'AWAITING_CONFIRMATION'`);
  } else if (queue === 'needs_action') {
    clauses.push(`needs_action = 1 AND COALESCE(visibility_state, '') != 'CUSTOMER_SUPPORT' AND COALESCE(conversation_status, '') != 'OPEN'`);
  } else if (queue === 'confirmed') {
    clauses.push(`confirmation_status = 'CUSTOMER_CONFIRMED'`);
  } else if (queue === 'on_hold') {
    clauses.push(`confirmation_status = 'ON_HOLD' AND needs_action = 0 AND COALESCE(conversation_status, '') != 'OPEN' AND COALESCE(visibility_state, 'ON_HOLD') = 'ON_HOLD'`);
  } else if (queue === 'customer_support') {
    clauses.push(`conversation_status = 'OPEN'`);
  }

  if (query.length > 0) {
    const like = `%${query.toLowerCase()}%`;
    clauses.push(
      `(LOWER(order_number) LIKE ? OR LOWER(customer_name) LIKE ? OR LOWER(phone) LIKE ?)`,
    );
    params.push(like, like, like);
  }

  const effectiveNowIso = getNowIso(db);
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const orderSql =
    queue === 'needs_action' || queue === 'all'
      ? `ORDER BY
          CASE WHEN needs_action = 1 THEN 0 ELSE 1 END ASC,
          CASE WHEN confirmation_status = 'AWAITING_CONFIRMATION' AND reminders_stopped = 0 AND next_reminder_at IS NOT NULL AND next_reminder_at <= ? THEN 0 ELSE 1 END ASC,
          updated_at DESC,
          rowid DESC`
      : `ORDER BY
          CASE WHEN confirmation_status = 'AWAITING_CONFIRMATION' AND reminders_stopped = 0 AND next_reminder_at IS NOT NULL AND next_reminder_at <= ? THEN 0 ELSE 1 END ASC,
          updated_at DESC,
          rowid DESC`;

  const rows = db
    .prepare(`SELECT * FROM orders ${whereSql} ${orderSql}`)
    .all(...params, effectiveNowIso) as unknown as OrderRow[];

  const latestOutboundByOrder = new Map<string, OutboundSummary>();
  const latestHermesByOrder = new Map<string, HermesAnalysis>();
  if (rows.length > 0) {
    const outboundRows = db
      .prepare(
        `SELECT m.order_id, m.delivery_status, m.read_at
         FROM messages m
         INNER JOIN (
           SELECT order_id, MAX(rowid) AS max_rowid
           FROM messages
           WHERE direction = 'OUTBOUND'
           GROUP BY order_id
         ) latest ON latest.max_rowid = m.rowid`,
      )
      .all() as unknown as Array<{ order_id: string; delivery_status: DeliveryStatus; read_at: string | null }>;
    for (const msg of outboundRows) {
      latestOutboundByOrder.set(msg.order_id, {
        delivery_status: msg.delivery_status,
        read_at: msg.read_at,
      });
    }

    const hermesRows = db
      .prepare(
        `SELECT m.order_id, m.hermes_json
         FROM messages m
         INNER JOIN (
           SELECT order_id, MAX(rowid) AS max_rowid
           FROM messages
           WHERE hermes_json IS NOT NULL
           GROUP BY order_id
         ) latest ON latest.max_rowid = m.rowid`,
      )
      .all() as unknown as Array<{ order_id: string; hermes_json: string }>;
    for (const hRow of hermesRows) {
      try {
        latestHermesByOrder.set(hRow.order_id, JSON.parse(hRow.hermes_json) as HermesAnalysis);
      } catch {
        // ignore malformed json
      }
    }
  }

  return {
    orders: rows.map((row) =>
      mapOrderRow(
        row,
        latestOutboundByOrder.get(row.id) ?? null,
        effectiveNowIso,
        latestHermesByOrder.get(row.id) ?? null,
      ),
    ),
    counts: getQueueCounts(db),
    queue,
    query,
  };
}

export function getOrderDetail(
  db: DatabaseSync,
  orderId: string,
): {
  order: OrderRecord;
  messages: MessageRecord[];
  timeline: TimelineEventRecord[];
} {
  const order = enrichOrderById(db, orderId);

  const messageRows = db
    .prepare('SELECT * FROM messages WHERE order_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(orderId) as unknown as MessageRow[];

  const timelineRows = db
    .prepare('SELECT * FROM timeline_events WHERE order_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(orderId) as unknown as TimelineRow[];


  return {
    order,
    messages: messageRows.map(mapMessageRow),
    timeline: timelineRows.map(mapTimelineRow),
  };
}

// Logical template key, independent of a Meta template rename between restarts.
export const ORDER_CONFIRMED_ACK = 'order_confirmed_v1';
export const HELP_ACK = 'help_ack_v1';
const CHAT_CONFIRM_NOTE = 'Customer confirmation recorded by owner in WhatsApp chat';

export function handleWhatsAppButtonTap(
  db: DatabaseSync,
  rawInput: WhatsAppButtonTapInput,
  config: AppConfig = loadConfig(),
): {
  idempotent: boolean;
  order: OrderRecord;
  message: MessageRecord | null;
} {
  if (!rawInput || typeof rawInput !== 'object') {
    throw new AppError(400, 'Request body is required');
  }
  const orderId = typeof rawInput.orderId === 'string' ? rawInput.orderId.trim() : '';
  if (!orderId) {
    throw new AppError(400, 'orderId is required');
  }
  if (rawInput.buttonId !== 'confirm' && rawInput.buttonId !== 'help') {
    throw new AppError(400, 'buttonId must be "confirm" or "help"');
  }
  const actionToken = typeof rawInput.actionToken === 'string' ? rawInput.actionToken.trim() : '';
  if (!actionToken) {
    throw new AppError(400, 'actionToken is required');
  }
  const normalizedFromPhone = normalizePhone(rawInput.fromPhone);

  const result = runInTransaction(db, () => {
    const orderRow = getOrderRowOrThrow(db, orderId);

    if (!orderRow.phone || normalizedFromPhone !== orderRow.phone) {
      throw new AppError(403, 'Sender phone does not match order customer phone');
    }

    if (actionToken !== orderRow.action_token) {
      throw new AppError(403, 'Invalid actionToken for this order');
    }

    if (orderRow.confirmation_status === 'CANCELLED' || orderRow.confirmation_status === 'OPTED_OUT') {
      throw new AppError(
        409,
        `Cannot process WhatsApp button when order is ${orderRow.confirmation_status}`,
      );
    }

    const now = getNowIso(db);

    if (rawInput.buttonId === 'confirm') {
      if (orderRow.confirmation_status === 'CUSTOMER_CONFIRMED') {
        insertTimelineEvent(
          db,
          orderId,
          'WHATSAPP_CONFIRM_DUPLICATE_IGNORED',
          'CUSTOMER',
        'Duplicate confirmation ignored.',
          { buttonId: 'confirm', fromPhone: normalizedFromPhone },
          now,
        );
        const latestInbound = db
          .prepare(
            `SELECT * FROM messages WHERE order_id = ? AND direction = 'INBOUND' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(orderId) as unknown as MessageRow | undefined;

        return {
          idempotent: true,
          order: enrichOrderById(db, orderId),
          message: latestInbound ? mapMessageRow(latestInbound) : null,
        };
      }

      const inboundMsgId = generateId('msg');
      db.prepare(
        `INSERT INTO messages (
          id, order_id, direction, channel, template_name, body, buttons_json, action_token,
          delivery_status, delivered_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DELIVERED', ?, ?)`,
      ).run(
        inboundMsgId,
        orderId,
        'INBOUND',
        'WHATSAPP',
        null,
        'Confirm order',
        '[]',
        actionToken,
        now,
        now,
      );

      db.prepare(
        `UPDATE orders
         SET confirmation_status = 'CUSTOMER_CONFIRMED',
             confirmation_source = 'WHATSAPP',
             confirmation_note = 'Confirmed via WhatsApp interactive button',
             reminders_stopped = 1,
             next_reminder_at = NULL,
             needs_action = 0,
             action_reason = NULL,
             visibility_state = 'CONFIRMED',
             skip_reason = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(now, orderId);

      if (orderRow.conversation_status === 'OPEN') closeSupport(db, orderId, now, 'Customer confirmed via WhatsApp');

      // Commit the receipt with the confirmation. Only the staging worker sends it.
      if (config.stagingRecipient && canAcknowledge(db,config,orderRow.phone,orderId) && orderRow.whatsapp_opt_in === 1) {
        const receiptId = 'msg_confirmed_' + orderId;
        const queued = db.prepare(
          `INSERT INTO messages (id, order_id, direction, channel, template_name, body, delivery_status, created_at)
           VALUES (?, ?, 'OUTBOUND', 'WHATSAPP', ?, ?, 'QUEUED', ?)
           ON CONFLICT(id) DO NOTHING`,
        ).run(receiptId, orderId, ORDER_CONFIRMED_ACK,
          `Your Nasalux order ${orderRow.order_number} is confirmed.`, now);
        if (queued.changes) {
          insertTimelineEvent(db, orderId, 'WHATSAPP_QUEUED', 'SYSTEM',
            'Queued WhatsApp order confirmation receipt.', { messageId: receiptId }, now);
        }
      }

      insertTimelineEvent(
        db,
        orderId,
        'WHATSAPP_BUTTON_TAPPED',
        'CUSTOMER',
        `Customer tapped "Confirm order" via WhatsApp (${normalizedFromPhone}). Reminders stopped.`,
        { buttonId: 'confirm', payload: `confirm:${orderId}:${actionToken}` },
        now,
      );

      const msgRow = db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(inboundMsgId) as unknown as MessageRow;

      return {
        idempotent: false,
        order: enrichOrderById(db, orderId),
        message: mapMessageRow(msgRow),
      };
    }

    // buttonId === 'help'

    openSupport(db, orderRow, now);
    const wasAlreadyFlagged =
      orderRow.needs_action === 1 &&
      orderRow.action_reason === 'CUSTOMER_REQUESTED_HELP';

    const inboundMsgId = generateId('msg');
    db.prepare(
      `INSERT INTO messages (
        id, order_id, direction, channel, template_name, body, buttons_json, action_token,
        delivery_status, delivered_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DELIVERED', ?, ?)`,
    ).run(
      inboundMsgId,
      orderId,
      'INBOUND',
      'WHATSAPP',
      null,
      'Need help',
      '[]',
      actionToken,
      now,
      now,
    );

    if (orderRow.confirmation_status === 'CUSTOMER_CONFIRMED') {
      db.prepare(
        `UPDATE orders
         SET needs_action = 1,
             action_reason = 'CUSTOMER_REQUESTED_HELP',
             skip_reason = NULL,
             reminders_stopped = 1,
             next_reminder_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(now, orderId);
    } else {
      db.prepare(
        `UPDATE orders
         SET confirmation_status = 'ON_HOLD',
             needs_action = 1,
             action_reason = 'CUSTOMER_REQUESTED_HELP',
             visibility_state = 'CUSTOMER_SUPPORT',
             skip_reason = NULL,
             reminders_stopped = 1,
             next_reminder_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(now, orderId);
    }

    insertTimelineEvent(
      db,
      orderId,
      'WHATSAPP_BUTTON_TAPPED',
      'CUSTOMER',
      `Customer tapped "Need help" via WhatsApp (${normalizedFromPhone}).`,
      { buttonId: 'help', payload: `help:${orderId}:${actionToken}` },
      now,
    );

    insertTimelineEvent(
      db,
      orderId,
      'ORDER_NEEDS_ACTION',
      'SYSTEM',
      orderRow.confirmation_status === 'CUSTOMER_CONFIRMED'
        ? 'Help requested on a confirmed order. Owner follow-up needed.'
        : 'Order on hold. Automated reminders paused.',
      { actionReason: 'CUSTOMER_REQUESTED_HELP' },
      now,
    );

    if (!wasAlreadyFlagged && config.stagingRecipient && canAcknowledge(db,config,orderRow.phone,orderId) &&
        orderRow.whatsapp_opt_in === 1) {
      const id = 'msg_help_' + orderId;
      const body = `Hi ${orderRow.customer_name} 👋 We’ve received your help request for order ${orderRow.order_number}.\n\nSomeone from the Nasalux team will contact you on WhatsApp. Thank you for your patience!`;
      const queued = db.prepare(
        `INSERT INTO messages (id, order_id, direction, channel, template_name, body, delivery_status, created_at)
         VALUES (?, ?, 'OUTBOUND', 'WHATSAPP', ?, ?, 'QUEUED', ?)
         ON CONFLICT(id) DO NOTHING`,
      ).run(id, orderId, HELP_ACK, body, now);
      if (queued.changes) {
        insertTimelineEvent(db, orderId, 'WHATSAPP_QUEUED', 'SYSTEM',
          'Queued WhatsApp help acknowledgement.', { messageId: id }, now);
      }
    }

    const updatedOrder = enrichOrderById(db, orderId);
    if (!wasAlreadyFlagged) {
      createOwnerAlertAndNotify(db, config, now, {
        order: updatedOrder,
        alertType: 'CUSTOMER_HELP',
        title: 'Customer requested help',
        message: `Customer ${updatedOrder.customerName} tapped "Need help" on WhatsApp.`,
      });
    }

    const msgRow = db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(inboundMsgId) as unknown as MessageRow;

    return {
      idempotent: wasAlreadyFlagged,
      order: updatedOrder,
      message: mapMessageRow(msgRow),
    };
  });

  if (!result.idempotent) {
    const hub = getRealtimeHub(db);
    hub.markActivity();
    hub.emit('order.updated', { order: result.order });
    if (result.message) {
      hub.emit('message.created', { orderId: result.order.id, message: result.message });
    }
    const ackId = rawInput.buttonId === 'confirm' ? `msg_confirmed_${orderId}` : `msg_help_${orderId}`;
    const ackRow = db
      .prepare("SELECT * FROM messages WHERE id = ? AND delivery_status = 'QUEUED'")
      .get(ackId) as unknown as MessageRow | undefined;
    if (ackRow) {
      hub.emit('message.created', { orderId: result.order.id, message: mapMessageRow(ackRow) });
      hub.requestFlush();
    }
  }

  return result;
}

export function handleWhatsAppStatusUpdate(
  db: DatabaseSync,
  config: AppConfig,
  rawInput: WhatsAppStatusInput,
): {
  message: MessageRecord;
  order: OrderRecord;
  alert: OwnerAlertRecord | null;
} {
  if (!rawInput || typeof rawInput !== 'object') {
    throw new AppError(400, 'Request body is required');
  }
  const messageId = typeof rawInput.messageId === 'string' ? rawInput.messageId.trim() : '';
  if (!messageId) {
    throw new AppError(400, 'messageId is required');
  }
  const validStatuses = new Set(['SENT', 'DELIVERED', 'READ', 'FAILED']);
  if (!validStatuses.has(rawInput.status)) {
    throw new AppError(400, 'status must be one of SENT, DELIVERED, READ, FAILED');
  }

  let staleIgnored = false;
  let externalDeliveryMs: number | null = null;

  const result = runInTransaction(db, () => {
    const msgRow = db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(messageId) as unknown as MessageRow | undefined;
    if (!msgRow) {
      throw new AppError(404, `Message "${messageId}" not found`);
    }
    if (msgRow.direction !== 'OUTBOUND') {
      throw new AppError(400, 'Delivery status updates apply only to OUTBOUND messages');
    }

    const now = getNowIso(db);
    const eventTime =
      typeof rawInput.occurredAt === 'string' && rawInput.occurredAt.trim()
        ? rawInput.occurredAt.trim()
        : now;
    const failureReason =
      rawInput.status === 'FAILED'
        ? (typeof rawInput.failureReason === 'string' && rawInput.failureReason.trim()) ||
          'Simulated WhatsApp delivery failure'
        : null;

    const statusOrder: Record<DeliveryStatus, number> = {
      QUEUED: 0,
      SENT: 1,
      DELIVERED: 2,
      READ: 3,
      FAILED: 2,
    };
    const isStaleDowngrade =
      msgRow.delivery_status === 'READ' && rawInput.status !== 'READ'
        ? true
        : rawInput.status !== 'FAILED' &&
          msgRow.delivery_status !== 'FAILED' &&
          statusOrder[rawInput.status] < statusOrder[msgRow.delivery_status];

    if (isStaleDowngrade) {
      staleIgnored = true;
      insertTimelineEvent(
        db,
        msgRow.order_id,
        'WHATSAPP_STATUS_STALE_IGNORED',
        'SYSTEM',
        `Ignored out-of-order status "${rawInput.status}" for message ${messageId} (already "${msgRow.delivery_status}").`,
        { messageId, currentStatus: msgRow.delivery_status, incomingStatus: rawInput.status },
        now,
      );
      const updatedMsg = db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(messageId) as unknown as MessageRow;
      return {
        message: mapMessageRow(updatedMsg),
        order: enrichOrderById(db, msgRow.order_id),
        alert: null,
      };
    }

    if (rawInput.status === 'DELIVERED' && msgRow.sent_at) {
      const sentMs = Date.parse(msgRow.sent_at);
      const deliveredMs = Date.parse(eventTime);
      if (Number.isFinite(sentMs) && Number.isFinite(deliveredMs) && deliveredMs >= sentMs) {
        externalDeliveryMs = Math.round(deliveredMs - sentMs);
      }
    }

    if (rawInput.status === 'SENT') {
      db.prepare(
        `UPDATE messages SET delivery_status = 'SENT', sent_at = COALESCE(sent_at, ?) WHERE id = ?`,
      ).run(eventTime, messageId);
    } else if (rawInput.status === 'DELIVERED') {
      db.prepare(
        `UPDATE messages
         SET delivery_status = CASE WHEN delivery_status = 'READ' THEN 'READ' ELSE 'DELIVERED' END,
             sent_at = COALESCE(sent_at, ?),
             delivered_at = COALESCE(delivered_at, ?)
         WHERE id = ?`,
      ).run(eventTime, eventTime, messageId);
    } else if (rawInput.status === 'READ') {
      db.prepare(
        `UPDATE messages
         SET delivery_status = 'READ',
             sent_at = COALESCE(sent_at, ?),
             delivered_at = COALESCE(delivered_at, ?),
             read_at = COALESCE(read_at, ?)
         WHERE id = ?`,
      ).run(eventTime, eventTime, eventTime, messageId);
    } else if (rawInput.status === 'FAILED') {
      db.prepare(
        `UPDATE messages
         SET delivery_status = 'FAILED',
             failed_at = ?,
             failure_reason = ?
         WHERE id = ?`,
      ).run(eventTime, failureReason, messageId);
    }

    insertTimelineEvent(
      db,
      msgRow.order_id,
      'WHATSAPP_STATUS_UPDATED',
      'SYSTEM',
      rawInput.status === 'FAILED'
        ? `WhatsApp message ${messageId} marked FAILED (${failureReason}).`
        : `WhatsApp message ${messageId} delivery status updated to ${rawInput.status}.`,
      { messageId, status: rawInput.status, failureReason },
      now,
    );

    let alert: OwnerAlertRecord | null = null;
    if (rawInput.status === 'FAILED') {
      const orderRow = getOrderRowOrThrow(db, msgRow.order_id);
      const actionReason = `WhatsApp delivery failed: ${failureReason}`;

      if (msgRow.template_name === 'owner_manual_reply') {
        db.prepare(`UPDATE orders SET needs_action=1, action_reason=COALESCE(action_reason, ?),
          visibility_state=CASE WHEN visibility_state IN ('CONFIRMED','CUSTOMER_SUPPORT','CANCELLED','PREPAID') THEN visibility_state ELSE 'NEEDS_ACTION' END,
          skip_reason=COALESCE(skip_reason, ?),
          updated_at=? WHERE id=?`).run(actionReason, actionReason, now, msgRow.order_id);
      } else if (msgRow.template_name === HELP_ACK) {
        // Leave the support reason and order state intact, even on a late failure.
        db.prepare('UPDATE orders SET needs_action = 1, updated_at = ? WHERE id = ?').run(now, msgRow.order_id);
      } else if (orderRow.confirmation_status === 'AWAITING_CONFIRMATION' || orderRow.confirmation_status === 'ON_HOLD') {
        db.prepare(
          `UPDATE orders
           SET confirmation_status = 'ON_HOLD',
               needs_action = 1,
               action_reason = ?,
               visibility_state = 'NEEDS_ACTION',
               skip_reason = ?,
               reminders_stopped = 1,
               next_reminder_at = NULL,
               updated_at = ?
           WHERE id = ?`,
        ).run(actionReason, actionReason, now, msgRow.order_id);
      } else {
        db.prepare(
          `UPDATE orders
           SET needs_action = 1,
               action_reason = ?,
               skip_reason = ?,
               reminders_stopped = 1,
               next_reminder_at = NULL,
               updated_at = ?
           WHERE id = ?`,
        ).run(actionReason, actionReason, now, msgRow.order_id);
      }

      insertTimelineEvent(
        db,
        msgRow.order_id,
        'ORDER_NEEDS_ACTION',
        'SYSTEM',
        msgRow.template_name === 'owner_manual_reply'
          ? 'Manual WhatsApp reply failed. Review the conversation.'
          : msgRow.template_name === HELP_ACK
          ? 'Help acknowledgement failed. Follow up with the customer manually.'
          : msgRow.template_name === ORDER_CONFIRMED_ACK
          ? 'WhatsApp receipt failed. Order confirmation preserved for manual follow-up.'
          : 'WhatsApp delivery failed. Reminders paused for manual follow-up.',
        { actionReason },
        now,
      );

      const updatedOrder = enrichOrderById(db, msgRow.order_id);
      alert = createOwnerAlertAndNotify(db, config, now, {
        order: updatedOrder,
        alertType: 'DELIVERY_FAILED',
        title: 'WhatsApp delivery failed',
        message: msgRow.template_name === 'owner_manual_reply'
          ? `${actionReason}. Check the manual reply before sending again.`
          : `${actionReason}. Automated reminders paused; manual follow-up needed.`,
      }).alert;
    }

    const updatedMsg = db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(messageId) as unknown as MessageRow;
    const order = enrichOrderById(db, msgRow.order_id);

    return {
      message: mapMessageRow(updatedMsg),
      order,
      alert,
    };
  });

  if (!staleIgnored) {
    const hub = getRealtimeHub(db);
    hub.markActivity();
    hub.emit('message.status', {
      orderId: result.order.id,
      messageId: result.message.id,
      deliveryStatus: result.message.deliveryStatus,
      message: result.message,
    });
    if (rawInput.status === 'FAILED' || result.alert) {
      hub.emit('order.updated', { order: result.order });
    }
    if (externalDeliveryMs !== null) {
      recordLatencyTrace(db, {
        orderId: result.order.id,
        messageId: result.message.id,
        traceType: 'external_delivery',
        externalDeliveryMs,
      });
      emitDiagnosticsUpdate(db);
    }
  }

  return result;
}

export const OPT_OUT_PATTERN = /\b(stop|unsubscribe|opt[\s-]?out|band karo|mat bhejo)\b/i;

// A full reference like #12345 must never match #1234 or a shorter test-order prefix.
function mentionsOrderNumber(row: OrderRow, text: string): boolean {
  const number = row.order_number.toLowerCase();
  const bare = number.replace(/^#/, '');
  const needle = bare.length >= 4 ? bare : number;
  if (!needle) return false;
  const lower = text.toLowerCase();
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
    const before = lower[at - 1] ?? '';
    const after = lower[at + needle.length] ?? '';
    if (!/[a-z0-9_-]/.test(before) && !/[a-z0-9_-]/.test(after)) return true;
  }
  return false;
}

interface ReplySource {
  externalId?: string;
  senderId?: string;
  inboundAt?: number;
  unknownQuote?: boolean;
  inboxId?: string;
}

export function recordReplyWindow(db: DatabaseSync, orderId: string, phone: string, source: ReplySource) {
  if (!source.senderId || !source.inboundAt) return;
  db.prepare(`INSERT INTO whatsapp_reply_windows (order_id, sender_id, customer_phone, inbound_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(order_id) DO UPDATE SET
    sender_id=excluded.sender_id, customer_phone=excluded.customer_phone, inbound_at=excluded.inbound_at
    WHERE excluded.inbound_at >= whatsapp_reply_windows.inbound_at`)
    .run(orderId, source.senderId, phone, source.inboundAt);
}

function inboxChoices(db: DatabaseSync, phone: string) {
  return db.prepare(`SELECT id, order_number AS orderNumber, customer_name AS customerName,
    confirmation_status AS status, amount_inr AS amountInr, created_at AS createdAt
    FROM orders WHERE phone=? AND confirmation_status!='OPTED_OUT'
      AND (confirmation_status!='CANCELLED' OR conversation_status IS NOT NULL)
    ORDER BY created_at DESC, rowid DESC`).all(phone);
}

export function listWhatsAppInbox(db: DatabaseSync, config: AppConfig) {
  const rows = db.prepare(`SELECT id, phone, body, received_at AS receivedAt FROM whatsapp_inbox
    WHERE (sender_id IS NULL OR sender_id=?)
    ORDER BY received_at DESC, rowid DESC`)
    .all(config.meta.phoneNumberId).filter(r=>!config.stagingRecipient || r.phone===config.stagingRecipient ||
      customerOrder(db,config,String(r.phone)));
  const choices = new Map<string, ReturnType<typeof inboxChoices>>();
  return rows.map(row => {
    const phone = String(row.phone);
    if (!choices.has(phone)) choices.set(phone, inboxChoices(db, phone).filter(o=>
      !config.stagingRecipient || phone===config.stagingRecipient || customerOrder(db,config,phone,String(o.id))));
    return {...row, orders: choices.get(phone)};
  });
}

export function assignInboxReply(db: DatabaseSync, config: AppConfig, inboxId: string, orderId: unknown,
  runners: HermesRunners = {}) {
  if (typeof orderId !== 'string' || !orderId.trim()) throw new AppError(400, 'Select an order.');
  const row = db.prepare('SELECT * FROM whatsapp_inbox WHERE id=?').get(inboxId);
  if (!row) throw new AppError(409, 'Message already assigned or unavailable. Refresh the inbox.');
  if ((config.stagingRecipient && config.stagingRecipient !== row.phone && !customerOrder(db,config,String(row.phone),orderId)) ||
      (row.sender_id && row.sender_id !== config.meta.phoneNumberId)) {
    throw new AppError(403, 'This message belongs to another WhatsApp account or test phone.');
  }
  return handleWhatsAppReply(db, config, {fromPhone:String(row.phone), text:String(row.body), orderId}, runners, {
    inboxId, externalId:row.external_id ? String(row.external_id) : undefined,
    senderId:row.sender_id ? String(row.sender_id) : undefined,
    inboundAt:row.inbound_at ? Number(row.inbound_at) : undefined,
  });
}

export async function handleWhatsAppReply(
  db: DatabaseSync,
  config: AppConfig,
  rawInput: WhatsAppReplyInput,
  runners: HermesRunners = {},
  source: ReplySource = {},
): Promise<{
  matched: boolean;
  ambiguous: boolean;
  outcome: 'OPTED_OUT' | 'ON_HOLD_FREE_TEXT' | 'AMBIGUOUS_MULTI_ORDER';
  order: OrderRecord | null;
  orders: OrderRecord[];
  messages: MessageRecord[];
  alert: OwnerAlertRecord | null;
  hermesAnalysis: HermesAnalysis | null;
}> {
  if (!rawInput || typeof rawInput !== 'object') {
    throw new AppError(400, 'Request body is required');
  }
  const fromPhone = normalizePhone(rawInput.fromPhone);
  const text = typeof rawInput.text === 'string' ? rawInput.text.trim() : '';
  if (!text) {
    throw new AppError(400, 'Reply text is required');
  }

  const txResult = runInTransaction(db, () => {
    const now = getNowIso(db);
    let targetOrder: OrderRow | null = null;

    if (typeof rawInput.replyToMessageId === 'string' && rawInput.replyToMessageId.trim()) {
      const refMsg = db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(rawInput.replyToMessageId.trim()) as unknown as MessageRow | undefined;
      if (!refMsg) {
        throw new AppError(404, `Message "${rawInput.replyToMessageId}" not found`);
      }
      const row = getOrderRowOrThrow(db, refMsg.order_id);
      if (row.phone !== fromPhone || (config.stagingRecipient && fromPhone!==config.stagingRecipient && !customerOrder(db,config,fromPhone,row.id))) {
        throw new AppError(403, 'Sender phone does not match referenced message order phone');
      }
      targetOrder = row;
    } else if (typeof rawInput.orderId === 'string' && rawInput.orderId.trim()) {
      const row = getOrderRowOrThrow(db, rawInput.orderId.trim());
      if (row.phone !== fromPhone || (config.stagingRecipient && fromPhone!==config.stagingRecipient && !customerOrder(db,config,fromPhone,row.id))) {
        throw new AppError(403, 'Sender phone does not match specified order phone');
      }
      targetOrder = row;
    } else {
      const candidates = (db.prepare(`SELECT * FROM orders WHERE phone=?
        AND confirmation_status!='OPTED_OUT' AND (confirmation_status!='CANCELLED' OR conversation_status IS NOT NULL)
        ORDER BY created_at DESC, rowid DESC`)
        .all(fromPhone) as unknown as OrderRow[]).filter(o=>!config.stagingRecipient ||
          config.stagingRecipient===fromPhone || customerOrder(db,config,fromPhone,o.id));
      const references = candidates.filter(o => mentionsOrderNumber(o, text));
      if (!source.unknownQuote) {
        if (references.length === 1) targetOrder = references[0];
        else if (!references.length) {
          let choices = candidates;
          // Fresh staging samples supersede earlier runs for unquoted replies only.
          // Never apply this shortcut to real orders or delayed messages from a prior run.
          if (config.stagingRecipient === fromPhone && source.senderId && source.senderId === config.meta.phoneNumberId) {
            const runs = db.prepare('SELECT previous_order_id, order_id FROM staging_sample_retries ORDER BY seq DESC').all();
            if (runs.length) {
              const previous = new Set(runs.map(run => run.previous_order_id));
              choices = candidates.filter(o => !previous.has(o.id));
              const current = choices.find(o => o.id === runs[0].order_id);
              if (current) {
                const sent = db.prepare(`SELECT created_at FROM messages WHERE order_id=?
                  AND direction='OUTBOUND' AND template_name='order_confirmation_v1'
                  AND delivery_status IN ('SENT','DELIVERED','READ') LIMIT 1`).get(current.id);
                if (!sent || !source.inboundAt || Math.floor(Date.parse(String(sent.created_at))/1000) > Math.floor(source.inboundAt/1000))
                  choices = [];
              }
            }
          }
          const open = choices.filter(o => ['AWAITING_CONFIRMATION','ON_HOLD'].includes(o.confirmation_status));
          if (open.length === 1) targetOrder = open[0];
          else if (!open.length && choices.length === 1 && choices[0].conversation_status)
            targetOrder = choices[0];
        }
      }
    }

    const isOptOut = OPT_OUT_PATTERN.test(text);
    if (isOptOut) {
      // STOP also covers future orders, including ambiguous conversations.
      db.prepare('INSERT OR IGNORE INTO cod_opt_out(phone) VALUES(?)').run(fromPhone);
      db.prepare('DELETE FROM whatsapp_reply_windows WHERE customer_phone=?').run(fromPhone);
      db.prepare(`UPDATE orders SET whatsapp_opt_in=0, reminders_stopped=1, next_reminder_at=NULL
        WHERE phone=? AND confirmation_status NOT IN ('CANCELLED','OPTED_OUT')`).run(fromPhone);
    }
    if (!targetOrder) {
      db.prepare(`INSERT INTO whatsapp_inbox(id, phone, body, received_at, external_id, sender_id, inbound_at)
        VALUES (?,?,?,?,?,?,?)`).run(generateId('inbox'), fromPhone, text, now, source.externalId ?? null,
          source.senderId ?? null, source.inboundAt ?? null);
      return {
        matched: false, ambiguous: true, outcome: 'AMBIGUOUS_MULTI_ORDER' as const,
        order: null, orders: [], messages: [], alert: null, now,
      };
    }

    let receivedAt = now;
    if (source.inboxId) {
      if (targetOrder.confirmation_status === 'OPTED_OUT' ||
          (targetOrder.confirmation_status === 'CANCELLED' && !targetOrder.conversation_status))
        throw new AppError(409, 'Select an eligible order for this customer.');
      const item = db.prepare('DELETE FROM whatsapp_inbox WHERE id=? AND phone=? RETURNING received_at')
        .get(source.inboxId, fromPhone);
      if (!item) throw new AppError(409, 'This reply was already assigned.');
      receivedAt = String(item.received_at);
      insertTimelineEvent(db, targetOrder.id, 'INBOX_REPLY_ASSIGNED', 'OPERATOR',
        'Owner assigned a WhatsApp inbox message to this order.', {inboxId:source.inboxId}, now);
    }
    const msgId = generateId('msg');
    db.prepare(
      `INSERT INTO messages (
        id, order_id, direction, channel, template_name, body, buttons_json, action_token,
        delivery_status, delivered_at, created_at, external_message_id
      ) VALUES (?, ?, 'INBOUND', 'WHATSAPP', NULL, ?, '[]', NULL, 'DELIVERED', ?, ?, ?)`,
    ).run(msgId, targetOrder.id, text, receivedAt, receivedAt, source.externalId ?? null);
    if (!isOptOut && targetOrder.whatsapp_opt_in) recordReplyWindow(db, targetOrder.id, fromPhone, source);
    const truncatedText = text.length > 100 ? `${text.slice(0, 97)}...` : text;

    if (isOptOut) {
      const reason = 'Customer opted out via WhatsApp reply';
      db.prepare(
        `UPDATE orders
         SET confirmation_status = 'OPTED_OUT',
             conversation_status = CASE WHEN conversation_status IS NOT NULL THEN 'CLOSED' END,
             reminders_stopped = 1,
             next_reminder_at = NULL,
             needs_action = 1,
             action_reason = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(reason, now, targetOrder.id);

      insertTimelineEvent(
        db,
        targetOrder.id,
        'CUSTOMER_OPTED_OUT',
        'CUSTOMER',
        `Customer replied "${text}" (opt-out keyword matched). Order marked OPTED_OUT, reminders stopped.`,
        { text },
        now,
      );

      const updatedOrder = enrichOrderById(db, targetOrder.id);
      const msgRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(msgId) as unknown as MessageRow;
      const { alert } = createOwnerAlertAndNotify(db, config, now, {
        order: updatedOrder,
        alertType: 'OPTED_OUT',
        title: 'Customer opted out via WhatsApp',
        message: `Customer replied "${truncatedText}". Order marked OPTED_OUT.`,
      });

      return {
        matched: true,
        ambiguous: false,
        outcome: 'OPTED_OUT' as const,
        order: updatedOrder,
        orders: [updatedOrder],
        messages: [mapMessageRow(msgRow)],
        alert,
        now,
      };
    }

    openSupport(db, targetOrder, now);
    // Any other free-text reply -> NEVER auto-confirm/cancel; place ON_HOLD + needsAction=1
    const actionReason = `Customer sent free-text reply: "${truncatedText}"`;
    if (
      targetOrder.confirmation_status === 'AWAITING_CONFIRMATION' ||
      targetOrder.confirmation_status === 'ON_HOLD'
    ) {
      db.prepare(
        `UPDATE orders
         SET confirmation_status = 'ON_HOLD',
             reminders_stopped = 1,
             next_reminder_at = NULL,
             needs_action = 1,
             action_reason = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(actionReason, now, targetOrder.id);
    } else {
      db.prepare(
        `UPDATE orders
         SET reminders_stopped = 1,
             next_reminder_at = NULL,
             needs_action = 1,
             action_reason = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(actionReason, now, targetOrder.id);
    }

    insertTimelineEvent(
      db,
      targetOrder.id,
      'CUSTOMER_FREE_TEXT_REPLY',
      'CUSTOMER',
      `Customer replied "${text}". Not auto-confirmed; reminders stopped and flagged for owner review.`,
      { text },
      now,
    );

    const updatedOrder = enrichOrderById(db, targetOrder.id);
    const msgRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(msgId) as unknown as MessageRow;
    const { alert } = createOwnerAlertAndNotify(db, config, now, {
      order: updatedOrder,
      alertType: 'FREE_TEXT_REPLY',
      title: 'Customer sent free-text WhatsApp reply',
      message: `Customer replied "${truncatedText}". Review the conversation.`,
    });

    return {
      matched: true,
      ambiguous: false,
      outcome: 'ON_HOLD_FREE_TEXT' as const,
      order: updatedOrder,
      orders: [updatedOrder],
      messages: [mapMessageRow(msgRow)],
      alert,
      now,
    };
  });

  // Optional Hermes assistant (owner-review only; runs outside DB write lock)
  const primaryOrder = txResult.order ?? txResult.orders[0];
  let hermesAnalysis: HermesAnalysis | null = null;

  if (primaryOrder && getHermesSettings(db, config).enabled) {
    hermesAnalysis = await analyzeCustomerReply(
      db,
      config,
      primaryOrder,
      text,
      txResult.now,
      runners,
    );

    if (hermesAnalysis) {
      const hermesJson = JSON.stringify(hermesAnalysis);
      runInTransaction(db, () => {
        for (const m of txResult.messages) {
          db.prepare('UPDATE messages SET hermes_json = ? WHERE id = ?').run(hermesJson, m.id);
          insertTimelineEvent(
            db,
            m.orderId,
            'HERMES_ANALYSIS_ATTACHED',
            'SYSTEM',
            `Hermes suggested intent=${hermesAnalysis!.intent} (${hermesAnalysis!.language}, ${hermesAnalysis!.providerUsed}) for owner review.`,
            {
              messageId: m.id,
              intent: hermesAnalysis!.intent,
              language: hermesAnalysis!.language,
              providerUsed: hermesAnalysis!.providerUsed,
              modelBacked: hermesAnalysis!.modelBacked,
            },
            txResult.now,
          );
        }
      });

      const finalResult = {
        matched: txResult.matched,
        ambiguous: txResult.ambiguous,
        outcome: txResult.outcome,
        order: txResult.order ? enrichOrderById(db, txResult.order.id) : null,
        orders: txResult.orders.map((o) => enrichOrderById(db, o.id)),
        messages: txResult.messages.map((m) => ({ ...m, hermesAnalysis })),
        alert: txResult.alert,
        hermesAnalysis,
      };
      const hub = getRealtimeHub(db);
      hub.markActivity();
      if (finalResult.order) {
        hub.emit('order.updated', { order: finalResult.order });
      }
      for (const m of finalResult.messages) {
        hub.emit('message.created', { orderId: m.orderId, message: m });
      }
      if (source.inboxId) {
        hub.emit('inbox.updated', { action: 'assigned', inboxId: source.inboxId, orderId: finalResult.order?.id ?? null });
      }
      return finalResult;
    }
  }

  const finalResult = {
    matched: txResult.matched,
    ambiguous: txResult.ambiguous,
    outcome: txResult.outcome,
    order: txResult.order,
    orders: txResult.orders,
    messages: txResult.messages,
    alert: txResult.alert,
    hermesAnalysis: null,
  };
  const hub = getRealtimeHub(db);
  hub.markActivity();
  if (!finalResult.matched) {
    hub.emit('inbox.updated', { action: 'received', phone: fromPhone });
  } else {
    if (finalResult.order) {
      hub.emit('order.updated', { order: finalResult.order });
    }
    for (const m of finalResult.messages) {
      hub.emit('message.created', { orderId: m.orderId, message: m });
    }
    if (source.inboxId) {
      hub.emit('inbox.updated', { action: 'assigned', inboxId: source.inboxId, orderId: finalResult.order?.id ?? null });
    }
  }
  return finalResult;
}

export async function analyzeOrderInboundWithHermes(
  db: DatabaseSync,
  config: AppConfig,
  orderId: string,
  messageId?: string,
  runners: HermesRunners = {},
): Promise<{
  order: OrderRecord;
  message: MessageRecord;
  hermesAnalysis: HermesAnalysis;
}> {
  if (!getHermesSettings(db, config).enabled) {
    throw new AppError(409, 'Hermes assistant is currently disabled');
  }

  const order = enrichOrderById(db, orderId);
  const msgRow = (
    messageId
      ? db
          .prepare(`SELECT * FROM messages WHERE id = ? AND order_id = ? AND direction = 'INBOUND'`)
          .get(messageId, orderId)
      : db
          .prepare(
            `SELECT * FROM messages WHERE order_id = ? AND direction = 'INBOUND' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          )
          .get(orderId)
  ) as unknown as MessageRow | undefined;

  if (!msgRow) {
    throw new AppError(400, 'No inbound customer message found on this order to analyze');
  }

  const now = getNowIso(db);
  const hermesAnalysis = await analyzeCustomerReply(
    db,
    config,
    order,
    msgRow.body,
    now,
    runners,
  );
  if (!hermesAnalysis) {
    throw new AppError(409, 'Hermes assistant is currently disabled');
  }

  db.prepare('UPDATE messages SET hermes_json = ? WHERE id = ?').run(
    JSON.stringify(hermesAnalysis),
    msgRow.id,
  );
  insertTimelineEvent(
    db,
    orderId,
    'HERMES_ANALYSIS_ATTACHED',
    'SYSTEM',
    `Hermes analyzed inbound reply: intent=${hermesAnalysis.intent} (${hermesAnalysis.language}, ${hermesAnalysis.providerUsed}).`,
    {
      messageId: msgRow.id,
      intent: hermesAnalysis.intent,
      language: hermesAnalysis.language,
      providerUsed: hermesAnalysis.providerUsed,
    },
    now,
  );

  const updatedMsg = db
    .prepare('SELECT * FROM messages WHERE id = ?')
    .get(msgRow.id) as unknown as MessageRow;

  return {
    order: enrichOrderById(db, orderId),
    message: mapMessageRow(updatedMsg),
    hermesAnalysis,
  };
}

function openSupport(db: DatabaseSync, row: OrderRow, now: string) {
  if (row.conversation_status === 'OPEN') return;
  db.prepare("UPDATE orders SET conversation_status='OPEN' WHERE id=?").run(row.id);
  if (row.conversation_status === 'CLOSED') {
    insertTimelineEvent(db, row.id, 'CONVERSATION_REOPENED', 'CUSTOMER',
      'A new customer message reopened the conversation.', null, now);
  }
}

function closeSupport(db: DatabaseSync, orderId: string, now: string, reason: string, actor = 'SYSTEM') {
  db.prepare("UPDATE orders SET conversation_status='CLOSED', updated_at=? WHERE id=?").run(now, orderId);
  db.prepare(`UPDATE owner_alerts SET status='RESOLVED', resolved_at=?, resolution_note=?
    WHERE order_id=? AND status='OPEN' AND alert_type IN ('CUSTOMER_HELP','FREE_TEXT_REPLY','AMBIGUOUS_REPLY')`)
    .run(now, reason, orderId);
  insertTimelineEvent(db, orderId, 'CONVERSATION_ENDED', actor, reason, null, now);
}

// Bind decisions to what the owner actually reviewed, even across multiple tabs.
export function conversationControls(db: DatabaseSync, config: AppConfig, order: OrderRecord) {
  if (!order.conversationStatus || (config.stagingRecipient && order.phone !== config.stagingRecipient && !customerOrder(db,config,order.phone,order.id))) return null;
  const inbound = db.prepare(`SELECT id FROM messages WHERE order_id=? AND direction='INBOUND'
    ORDER BY rowid DESC LIMIT 1`).get(order.id);
  if (!inbound) return null;
  const sending = !!db.prepare(`SELECT 1 FROM messages WHERE order_id=? AND direction='OUTBOUND'
    AND delivery_status='QUEUED' AND template_name IN ('owner_manual_reply','help_ack_v1','order_confirmed_v1')
    AND NOT EXISTS (SELECT 1 FROM staging_claims WHERE message_id=messages.id AND outcome='suppressed')`).get(order.id);
  const pending = order.confirmationStatus === 'ON_HOLD';
  const confirmed = order.confirmationStatus === 'CUSTOMER_CONFIRMED';
  return {
    revision: [inbound.id, order.conversationStatus, order.confirmationStatus].join('/'),
    sending,
    confirm: !sending && pending && order.whatsappOptIn,
    cancel: !sending && (pending || confirmed),
    end: !sending && order.conversationStatus === 'OPEN',
  };
}

export function decideConversation(db: DatabaseSync, config: AppConfig, orderId: string,
  action: unknown, revision: unknown) {
  if (action !== 'confirm' && action !== 'cancel' && action !== 'end') {
    throw new AppError(400, 'Select a valid conversation action.');
  }
  const result = runInTransaction(db, () => {
    const order = enrichOrderById(db, orderId);
    const controls = conversationControls(db, config, order);
    if (!controls || controls.revision !== revision) {
      throw new AppError(409, 'The conversation changed. Review the latest message first.');
    }
    if (!controls[action]) {
      throw new AppError(409, controls.sending ? 'Wait for the pending reply to finish.' : 'This action is unavailable for the current order.');
    }
    if (action === 'confirm') {
      return manualConfirmOrder(db, orderId, CHAT_CONFIRM_NOTE, 'WHATSAPP').order;
    }
    if (action === 'cancel') {
      return cancelOrderTx(db, orderId, 'Cancelled by owner after WhatsApp conversation').order;
    }

    const now = getNowIso(db);
    closeSupport(db, orderId, now, 'Owner ended the conversation. Order status unchanged.', 'OPERATOR');
    // Keep unresolved alerts independent of the support thread.
    const remaining = db.prepare(`SELECT title FROM owner_alerts WHERE order_id=? AND status='OPEN'
      ORDER BY rowid DESC LIMIT 1`).get(orderId);
    if (order.actionReason === 'CUSTOMER_REQUESTED_HELP' ||
        order.actionReason?.startsWith('Customer sent free-text reply:') ||
        order.actionReason === 'Unmatched reply across multiple pending orders') {
      db.prepare('UPDATE orders SET needs_action=?, action_reason=? WHERE id=?')
        .run(remaining ? 1 : 0, remaining?.title ?? null, orderId);
    }
    return enrichOrderById(db, orderId);
  });

  const hub = getRealtimeHub(db);
  hub.markActivity();
  hub.emit('order.updated', { order: result });
  return result;
}

function cancelOrderTx(
  db: DatabaseSync,
  orderId: string,
  reason?: string,
): { order: OrderRecord } {
  const orderRow = getOrderRowOrThrow(db, orderId);

  const now = getNowIso(db);
  if (orderRow.conversation_status === 'OPEN') closeSupport(db, orderId, now, 'Order cancelled');
  const note =
    typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : 'Cancelled by operator';

  db.prepare(
    `UPDATE orders
     SET confirmation_status = 'CANCELLED',
         visibility_state = 'CANCELLED',
         skip_reason = COALESCE(?, skip_reason),
         reminders_stopped = 1,
         next_reminder_at = NULL,
         needs_action = 0,
         action_reason = NULL,
         confirmation_note = COALESCE(?, confirmation_note),
         updated_at = ?
     WHERE id = ?`,
  ).run(note, note, now, orderId);

  insertTimelineEvent(
    db,
    orderId,
    'ORDER_CANCELLED',
    'OPERATOR',
    `Order cancelled (${note}). Reminders stopped.`,
    { reason: note },
    now,
  );

  return {
    order: enrichOrderById(db, orderId),
  };
}

export function cancelOrder(
  db: DatabaseSync,
  orderId: string,
  reason?: string,
): { order: OrderRecord } {
  const result = runInTransaction(db, () => cancelOrderTx(db, orderId, reason));
  const hub = getRealtimeHub(db);
  hub.markActivity();
  hub.emit('order.updated', { order: result.order });
  return result;
}

export function ownerReply(
  db: DatabaseSync,
  orderId: string,
  input: { text: string; resolveAction?: boolean; clientRequestId?: string; requestId?: string },
): { order: OrderRecord; message: MessageRecord; clientRequestId?: string } {
  if (!input || typeof input !== 'object') {
    throw new AppError(400, 'Request body is required');
  }
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text) {
    throw new AppError(400, 'Reply text is required');
  }
  const clientRequestId =
    typeof input.clientRequestId === 'string' && input.clientRequestId.trim()
      ? input.clientRequestId.trim()
      : typeof input.requestId === 'string' && input.requestId.trim()
        ? input.requestId.trim()
        : undefined;

  const result = runInTransaction(db, () => {
    const orderRow = getOrderRowOrThrow(db, orderId);
    if (orderRow.conversation_status === 'CLOSED') throw new AppError(409, 'Conversation closed.');
    if (!orderRow.phone) {
      throw new AppError(400, 'Cannot send WhatsApp reply: order has no customer phone number');
    }

    const now = getNowIso(db);
    const msgId = generateId('msg');
    const externalMessageId = `wamid.demo.${msgId}`;

    db.prepare(
      `INSERT INTO messages (
        id, order_id, direction, channel, template_name, body, buttons_json, action_token,
        delivery_status, sent_at, external_message_id, created_at
      ) VALUES (?, ?, 'OUTBOUND', 'WHATSAPP', 'owner_manual_reply', ?, '[]', NULL, 'SENT', ?, ?, ?)`,
    ).run(msgId, orderId, text, now, externalMessageId, now);

    const resolveAction = input.resolveAction !== false;
    if (resolveAction) {
      db.prepare(
        `UPDATE orders
         SET needs_action = 0,
             action_reason = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(now, orderId);

      db.prepare(
        `UPDATE owner_alerts
         SET status = 'RESOLVED',
             resolved_at = ?,
             resolution_note = COALESCE(resolution_note, 'Resolved via owner WhatsApp reply')
         WHERE order_id = ? AND status = 'OPEN'`,
      ).run(now, orderId);
    } else {
      db.prepare(`UPDATE orders SET updated_at = ? WHERE id = ?`).run(now, orderId);
    }

    insertTimelineEvent(
      db,
      orderId,
      'OWNER_REPLIED',
      'OPERATOR',
      `Owner sent WhatsApp reply to ${orderRow.phone}: "${text}"${resolveAction ? ' (marked action resolved)' : ''}.`,
      { messageId: msgId, resolveAction },
      now,
    );

    const msgRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(msgId) as unknown as MessageRow;
    return {
      order: enrichOrderById(db, orderId),
      message: mapMessageRow(msgRow),
      ...(clientRequestId ? { clientRequestId } : {}),
    };
  });

  const hub = getRealtimeHub(db);
  hub.markActivity();
  hub.emit('message.created', {
    orderId,
    message: result.message,
    ...(clientRequestId ? { clientRequestId } : {}),
  });
  hub.emit('message.status', {
    orderId,
    messageId: result.message.id,
    deliveryStatus: result.message.deliveryStatus,
    message: result.message,
    ...(clientRequestId ? { clientRequestId } : {}),
  });
  hub.emit('order.updated', { order: result.order });
  return result;
}

export function pauseReminders(
  db: DatabaseSync,
  orderId: string,
  reason?: string,
): { order: OrderRecord } {
  const result = runInTransaction(db, () => {
    getOrderRowOrThrow(db, orderId);
    const now = getNowIso(db);
    const note = typeof reason === 'string' && reason.trim() ? reason.trim() : 'Paused by owner';

    db.prepare(
      `UPDATE orders
       SET reminders_stopped = 1,
           next_reminder_at = NULL,
           updated_at = ?
       WHERE id = ?`,
    ).run(now, orderId);

    insertTimelineEvent(
      db,
      orderId,
      'REMINDERS_PAUSED',
      'OPERATOR',
      `Automated WhatsApp reminders paused (${note}).`,
      { reason: note },
      now,
    );

    return {
      order: enrichOrderById(db, orderId),
    };
  });

  const hub = getRealtimeHub(db);
  hub.markActivity();
  hub.emit('order.updated', { order: result.order });
  return result;
}

export function resumeReminders(
  db: DatabaseSync,
  config: AppConfig,
  orderId: string,
): { order: OrderRecord } {
  const result = runInTransaction(db, () => {
    const orderRow = getOrderRowOrThrow(db, orderId);
    if (orderRow.confirmation_status !== 'AWAITING_CONFIRMATION') {
      throw new AppError(
        409,
        `Cannot resume reminders when confirmationStatus is ${orderRow.confirmation_status}`,
      );
    }
    if (orderRow.attempts_count >= 3) {
      throw new AppError(409, 'Cannot resume reminders: max 3 WhatsApp attempts already reached');
    }
    if (!orderRow.phone || orderRow.whatsapp_opt_in !== 1) {
      throw new AppError(409, 'Cannot resume reminders without customer phone and WhatsApp opt-in');
    }

    const nowDate = getNowDate(db);
    const now = nowDate.toISOString();
    const timings = getTimingSettings(db, config.defaultTimings);
    const delayMinutes =
      orderRow.attempts_count <= 1
        ? timings.reminder1DelayMinutes
        : Math.max(1, timings.reminder2DelayMinutes - timings.reminder1DelayMinutes);
    const nextReminderAt = addMinutesIso(nowDate, delayMinutes);

    db.prepare(
      `UPDATE orders
       SET reminders_stopped = 0,
           next_reminder_at = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(nextReminderAt, now, orderId);

    insertTimelineEvent(
      db,
      orderId,
      'REMINDERS_RESUMED',
      'OPERATOR',
      `Automated WhatsApp reminders resumed. Next reminder scheduled for ${nextReminderAt}.`,
      { nextReminderAt, attemptsCount: orderRow.attempts_count },
      now,
    );

    return {
      order: enrichOrderById(db, orderId),
    };
  });

  const hub = getRealtimeHub(db);
  hub.markActivity();
  hub.emit('order.updated', { order: result.order });
  return result;
}

export function phoneConfirmOrder(db: DatabaseSync, orderId: string, note: string) {
  const result = manualConfirmOrder(db, orderId, note, 'PHONE_MANUAL');
  if (!result.idempotent) {
    const hub = getRealtimeHub(db);
    hub.markActivity();
    hub.emit('order.updated', { order: result.order });
  }
  return result;
}

function manualConfirmOrder(
  db: DatabaseSync,
  orderId: string,
  note: string,
  source: 'PHONE_MANUAL' | 'WHATSAPP',
): {
  idempotent: boolean;
  order: OrderRecord;
} {
  const channel = source === 'WHATSAPP' ? 'WhatsApp chat' : 'phone';
  const trimmedNote = typeof note === 'string' ? note.trim() : '';
  if (!trimmedNote) {
    throw new AppError(400, 'Confirmation note is required for manual phone confirmation');
  }

  return runInTransaction(db, () => {
    const orderRow = getOrderRowOrThrow(db, orderId);
    if (
      orderRow.confirmation_status === 'CANCELLED' ||
      orderRow.confirmation_status === 'OPTED_OUT'
    ) {
      throw new AppError(
        409,
        `Cannot confirm order when confirmationStatus is ${orderRow.confirmation_status}`,
      );
    }

    const now = getNowIso(db);

    if (orderRow.confirmation_status === 'CUSTOMER_CONFIRMED') {
      db.prepare(
        `UPDATE owner_alerts
         SET status = 'RESOLVED',
             resolved_at = COALESCE(resolved_at, ?),
             resolution_note = COALESCE(resolution_note, ?)
         WHERE order_id = ? AND status = 'OPEN'`,
      ).run(now, `Phone confirmed: ${trimmedNote}`, orderId);


      return {
        idempotent: true,
        order: enrichOrderById(db, orderId),
      };
    }

    db.prepare(
      `UPDATE orders
       SET confirmation_status = 'CUSTOMER_CONFIRMED',
           confirmation_source = ?,
           confirmation_note = ?,
           reminders_stopped = 1,
           next_reminder_at = NULL,
           needs_action = 0,
           action_reason = NULL,
           visibility_state = 'CONFIRMED',
           skip_reason = NULL,
           updated_at = ?
       WHERE id = ?`,
    ).run(source, trimmedNote, now, orderId);
    if (orderRow.conversation_status === 'OPEN') closeSupport(db, orderId, now, 'Order confirmed by owner', 'OPERATOR');

    db.prepare(
      `UPDATE owner_alerts
       SET status = 'RESOLVED',
           resolved_at = ?,
           resolution_note = ?
       WHERE order_id = ? AND status = 'OPEN'`,
    ).run(now, `Confirmed via ${channel}: ${trimmedNote}`, orderId);

    insertTimelineEvent(
      db,
      orderId,
      source === 'WHATSAPP' ? 'CHAT_CONFIRMED' : 'PHONE_CONFIRMED',
      'OPERATOR',
      `Order confirmed manually via ${channel}. ${trimmedNote}`,
      { confirmationSource: source, confirmationNote: trimmedNote },
      now,
    );

    return {
      idempotent: false,
      order: enrichOrderById(db, orderId),
    };
  });
}

export function resolveOrderAction(
  db: DatabaseSync,
  orderId: string,
  note: string,
): { order: OrderRecord } {
  const trimmedNote = typeof note === 'string' ? note.trim() : '';
  if (!trimmedNote) {
    throw new AppError(400, 'Resolution note is required');
  }

  const result = runInTransaction(db, () => {
    getOrderRowOrThrow(db, orderId);
    const now = getNowIso(db);

    db.prepare(
      `UPDATE orders
       SET needs_action = 0,
           action_reason = NULL,
           updated_at = ?
       WHERE id = ?`,
    ).run(now, orderId);

    db.prepare(
      `UPDATE owner_alerts
       SET status = 'RESOLVED',
           resolved_at = ?,
           resolution_note = ?
       WHERE order_id = ? AND status = 'OPEN'`,
    ).run(now, trimmedNote, orderId);

    insertTimelineEvent(
      db,
      orderId,
      'ACTION_RESOLVED',
      'OPERATOR',
      `Owner resolved action item: "${trimmedNote}".`,
      { note: trimmedNote },
      now,
    );

    return {
      order: enrichOrderById(db, orderId),
    };
  });

  const hub = getRealtimeHub(db);
  hub.markActivity();
  hub.emit('order.updated', { order: result.order });
  return result;
}

export interface UpsertShopifyVisibleOrderInput {
  shopifyOrderId: string;
  orderNumber: string;
  customerName: string;
  phone: string;
  hasPhone: boolean;
  paymentMethod: PaymentMethod;
  amountInr: number;
  items: OrderItem[];
  whatsappOptIn: boolean;
  shopifyFulfillmentStatus: string | null;
  cancelled: boolean;
  shopifyUpdatedAt: string | null;
  createdAt?: string | null;
  automationEnabled: boolean;
  enrolledInAutomation: boolean;
  optedOut: boolean;
  eligibilityReason?: string | null;
}

function suppressPendingAutomationMessages(db: DatabaseSync, orderId: string, reason: string, now: string): void {
  const queued = db
    .prepare(
      `SELECT id FROM messages
       WHERE order_id = ?
         AND direction = 'OUTBOUND'
         AND delivery_status = 'QUEUED'
         AND (template_name IS NULL OR template_name NOT IN ('owner_manual_reply', 'order_confirmed_ack', 'help_ack'))`,
    )
    .all(orderId) as Array<{ id: string }>;

  for (const row of queued) {
    db.prepare(
      `INSERT OR IGNORE INTO staging_claims (message_id, claimed_at, outcome, error)
       VALUES (?, ?, 'suppressed', ?)`,
    ).run(row.id, now, reason);
  }
}

export function upsertShopifyDashboardOrder(
  db: DatabaseSync,
  input: UpsertShopifyVisibleOrderInput,
): { order: OrderRecord; created: boolean; changed: boolean } {
  const result = runInTransaction(db, () => {
    const now = getNowIso(db);
    const existing = db
      .prepare(
        `SELECT * FROM orders
         WHERE shopify_order_id = ? OR order_number = ?
         ORDER BY CASE WHEN shopify_order_id = ? THEN 0 ELSE 1 END
         LIMIT 1`,
      )
      .get(input.shopifyOrderId, input.orderNumber, input.shopifyOrderId) as unknown as OrderRow | undefined;

    const legacyColumn = db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name='dispatch_status'").get();
    const extraColumn = legacyColumn ? ', dispatch_status' : '';
    const extraValue = legacyColumn ? ", 'BLOCKED'" : '';

    const desiredPhone = input.hasPhone ? normalizePhone(input.phone) : '';
    const optInFlag: 0 | 1 = input.whatsappOptIn ? 1 : 0;
    const fulfillmentStatus = input.shopifyFulfillmentStatus || 'UNFULFILLED';

    let nextConfirmationStatus: ConfirmationStatus = 'ON_HOLD';
    let nextVisibilityState: VisibilityState = 'AUTOMATION_OFF';
    let nextNeedsAction: 0 | 1 = 0;
    let nextActionReason: string | null = null;
    let nextSkipReason: string | null = null;
    let nextRemindersStopped: 0 | 1 = 1;

    if (input.cancelled) {
      nextConfirmationStatus = 'CANCELLED';
      nextVisibilityState = 'CANCELLED';
      nextSkipReason = input.eligibilityReason || 'Cancelled in Shopify';
    } else if (input.paymentMethod === 'PREPAID') {
      nextConfirmationStatus = 'ON_HOLD';
      nextVisibilityState = 'PREPAID';
      nextSkipReason = input.eligibilityReason || 'Converted to prepaid';
    } else if (fulfillmentStatus === 'ON_HOLD') {
      nextConfirmationStatus = 'ON_HOLD';
      nextVisibilityState = 'ON_HOLD';
      nextSkipReason = input.eligibilityReason || 'Shopify ON_HOLD';
    } else if (!input.hasPhone) {
      nextConfirmationStatus = 'ON_HOLD';
      nextVisibilityState = 'NEEDS_ACTION';
      nextNeedsAction = 1;
      nextActionReason = input.eligibilityReason || 'Invalid or missing phone';
      nextSkipReason = nextActionReason;
    } else if (input.optedOut) {
      nextConfirmationStatus = 'OPTED_OUT';
      nextVisibilityState = 'OPTED_OUT';
      nextNeedsAction = 1;
      nextActionReason = 'Customer opted out of WhatsApp messages';
      nextSkipReason = 'Customer opted out';
    } else if (!input.whatsappOptIn) {
      nextConfirmationStatus = 'ON_HOLD';
      nextVisibilityState = 'NEEDS_ACTION';
      nextNeedsAction = 1;
      nextActionReason = input.eligibilityReason || 'WhatsApp consent missing';
      nextSkipReason = nextActionReason;
    } else if (!input.automationEnabled) {
      nextConfirmationStatus = 'ON_HOLD';
      nextVisibilityState = 'AUTOMATION_OFF';
      nextSkipReason = input.eligibilityReason || 'Automation OFF';
    } else if (!input.enrolledInAutomation) {
      nextConfirmationStatus = 'ON_HOLD';
      nextVisibilityState = 'AUTOMATION_OFF';
      nextSkipReason = input.eligibilityReason || 'Imported for visibility only';
    } else {
      nextConfirmationStatus = 'AWAITING_CONFIRMATION';
      nextVisibilityState = 'AWAITING_CONFIRMATION';
      nextRemindersStopped = 0;
    }

    if (!existing) {
      const orderId = generateId('ord');
      const actionToken = generateToken();
      const createdAt = input.createdAt || now;
      db.prepare(
        `INSERT INTO orders (
          id, order_number, customer_name, phone, payment_method, amount_inr, items_json,
          confirmation_status, needs_action, action_reason,
          confirmation_source, confirmation_note, attempts_count, action_token,
          reminders_stopped, whatsapp_opt_in, next_reminder_at,
          shopify_order_id, shopify_updated_at,
          visibility_state, shopify_fulfillment_status, skip_reason,
          created_at, updated_at${extraColumn}
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${extraValue})`,
      ).run(
        orderId,
        input.orderNumber,
        input.customerName || 'Customer',
        desiredPhone,
        input.paymentMethod,
        input.amountInr,
        JSON.stringify(input.items),
        nextConfirmationStatus,
        nextNeedsAction,
        nextActionReason,
        null,
        null,
        0,
        actionToken,
        nextRemindersStopped,
        optInFlag,
        null,
        input.shopifyOrderId,
        input.shopifyUpdatedAt,
        nextVisibilityState,
        fulfillmentStatus,
        nextSkipReason,
        createdAt,
        now,
      );

      insertTimelineEvent(
        db,
        orderId,
        'ORDER_SYNCED_FROM_SHOPIFY',
        'SYSTEM',
        `Imported Shopify order ${input.orderNumber} (${VISIBILITY_STATUS_LABELS[nextVisibilityState]}${nextSkipReason ? `: ${nextSkipReason}` : ''}).`,
        {
          shopifyOrderId: input.shopifyOrderId,
          visibilityState: nextVisibilityState,
          skipReason: nextSkipReason,
          shopifyFulfillmentStatus: fulfillmentStatus,
        },
        now,
      );

      return {
        order: enrichOrderById(db, orderId),
        created: true,
        changed: true,
      };
    }

    const currentVisibility = computeVisibilityState(existing);
    const preserveCustomerOutcome =
      existing.confirmation_status === 'CUSTOMER_CONFIRMED' ||
      existing.conversation_status === 'OPEN';

    let finalConfirmationStatus = existing.confirmation_status;
    let finalVisibilityState = existing.visibility_state ?? currentVisibility;
    let finalNeedsAction = existing.needs_action;
    let finalActionReason = existing.action_reason;
    let finalSkipReason = existing.skip_reason;
    let finalRemindersStopped = existing.reminders_stopped;
    let finalNextReminderAt = existing.next_reminder_at;
    let finalPaymentMethod = input.paymentMethod;

    if (input.cancelled && existing.confirmation_status !== 'CANCELLED') {
      finalConfirmationStatus = 'CANCELLED';
      finalVisibilityState = 'CANCELLED';
      finalNeedsAction = 0;
      finalActionReason = null;
      finalSkipReason = 'Cancelled in Shopify';
      finalRemindersStopped = 1;
      finalNextReminderAt = null;
      suppressPendingAutomationMessages(db, existing.id, 'Order cancelled in Shopify', now);
      insertTimelineEvent(
        db,
        existing.id,
        'ORDER_CANCELLED',
        'SYSTEM',
        `Shopify marked order ${existing.order_number} as cancelled. Stopped pending automation.`,
        { shopifyOrderId: input.shopifyOrderId },
        now,
      );
    } else if (!input.cancelled && input.paymentMethod === 'PREPAID' && currentVisibility !== 'PREPAID') {
      finalPaymentMethod = 'PREPAID';
      finalVisibilityState = 'PREPAID';
      if (existing.confirmation_status === 'AWAITING_CONFIRMATION') {
        finalConfirmationStatus = 'ON_HOLD';
      }
      finalNeedsAction = 0;
      finalActionReason = null;
      finalSkipReason = 'Converted to prepaid';
      finalRemindersStopped = 1;
      finalNextReminderAt = null;
      suppressPendingAutomationMessages(db, existing.id, 'Order converted to prepaid in Shopify', now);
      insertTimelineEvent(
        db,
        existing.id,
        'SHOPIFY_CONVERTED_TO_PREPAID',
        'SYSTEM',
        `Order ${existing.order_number} converted to prepaid in Shopify. Stopped pending automation.`,
        { shopifyOrderId: input.shopifyOrderId },
        now,
      );
    } else if (!input.cancelled && existing.confirmation_status !== 'CANCELLED' && input.paymentMethod === 'COD' && !preserveCustomerOutcome) {
      if (existing.attempts_count === 0) {
        // Note: re-evaluate unconfirmed & un-messaged orders (including hold release, consent fix, or automation toggle).
        finalConfirmationStatus = nextConfirmationStatus;
        finalVisibilityState = nextVisibilityState;
        finalNeedsAction = nextNeedsAction;
        finalActionReason = nextActionReason;
        finalSkipReason = nextSkipReason;
        finalRemindersStopped = nextRemindersStopped;
        if (nextRemindersStopped === 1) {
          finalNextReminderAt = null;
        }
      } else if (!input.hasPhone || !input.whatsappOptIn || input.optedOut) {
        finalConfirmationStatus = input.optedOut ? 'OPTED_OUT' : 'ON_HOLD';
        finalVisibilityState = input.optedOut ? 'OPTED_OUT' : 'NEEDS_ACTION';
        finalNeedsAction = 1;
        finalActionReason = input.eligibilityReason || (!input.hasPhone ? 'Invalid or missing phone' : 'WhatsApp consent missing');
        finalSkipReason = finalActionReason;
        finalRemindersStopped = 1;
        finalNextReminderAt = null;
        suppressPendingAutomationMessages(db, existing.id, finalActionReason, now);
      } else if (fulfillmentStatus === 'ON_HOLD' && currentVisibility !== 'ON_HOLD') {
        finalConfirmationStatus = 'ON_HOLD';
        finalVisibilityState = 'ON_HOLD';
        finalSkipReason = 'Shopify ON_HOLD';
        finalRemindersStopped = 1;
        finalNextReminderAt = null;
      } else if (
        fulfillmentStatus !== 'ON_HOLD' &&
        currentVisibility === 'ON_HOLD' &&
        existing.shopify_fulfillment_status === 'ON_HOLD'
      ) {
        finalVisibilityState = !input.hasPhone || !input.whatsappOptIn
          ? 'NEEDS_ACTION'
          : input.automationEnabled
            ? 'AWAITING_CONFIRMATION'
            : 'AUTOMATION_OFF';
        finalConfirmationStatus = finalVisibilityState === 'AWAITING_CONFIRMATION' ? 'AWAITING_CONFIRMATION' : 'ON_HOLD';
        finalNeedsAction = finalVisibilityState === 'NEEDS_ACTION' ? 1 : 0;
        finalActionReason = finalVisibilityState === 'NEEDS_ACTION' ? (input.eligibilityReason || 'Review eligibility') : null;
        finalSkipReason = finalVisibilityState === 'AWAITING_CONFIRMATION'
          ? null
          : (input.eligibilityReason || (input.automationEnabled ? null : 'Automation OFF'));
      }
    }

    const effectivePhone = desiredPhone || existing.phone;
    const effectiveItemsJson = JSON.stringify(input.items);
    const hasChanges =
      existing.shopify_order_id !== input.shopifyOrderId ||
      existing.customer_name !== (input.customerName || existing.customer_name) ||
      existing.phone !== effectivePhone ||
      existing.payment_method !== finalPaymentMethod ||
      existing.amount_inr !== input.amountInr ||
      existing.items_json !== effectiveItemsJson ||
      existing.whatsapp_opt_in !== optInFlag ||
      existing.shopify_fulfillment_status !== fulfillmentStatus ||
      existing.confirmation_status !== finalConfirmationStatus ||
      (existing.visibility_state ?? currentVisibility) !== finalVisibilityState ||
      existing.needs_action !== finalNeedsAction ||
      existing.action_reason !== finalActionReason ||
      existing.skip_reason !== finalSkipReason ||
      existing.reminders_stopped !== finalRemindersStopped;

    if (!hasChanges) {
      return {
        order: enrichOrderById(db, existing.id),
        created: false,
        changed: false,
      };
    }

    db.prepare(
      `UPDATE orders
       SET shopify_order_id = ?,
           customer_name = ?,
           phone = ?,
           payment_method = ?,
           amount_inr = ?,
           items_json = ?,
           whatsapp_opt_in = ?,
           shopify_fulfillment_status = ?,
           shopify_updated_at = COALESCE(?, shopify_updated_at),
           confirmation_status = ?,
           visibility_state = ?,
           needs_action = ?,
           action_reason = ?,
           skip_reason = ?,
           reminders_stopped = ?,
           next_reminder_at = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      input.shopifyOrderId,
      input.customerName || existing.customer_name,
      effectivePhone,
      finalPaymentMethod,
      input.amountInr,
      effectiveItemsJson,
      optInFlag,
      fulfillmentStatus,
      input.shopifyUpdatedAt,
      finalConfirmationStatus,
      finalVisibilityState,
      finalNeedsAction,
      finalActionReason,
      finalSkipReason,
      finalRemindersStopped,
      finalNextReminderAt,
      now,
      existing.id,
    );

    if ((existing.visibility_state ?? currentVisibility) !== finalVisibilityState || existing.shopify_fulfillment_status !== fulfillmentStatus) {
      insertTimelineEvent(
        db,
        existing.id,
        'SHOPIFY_STATUS_REEVALUATED',
        'SYSTEM',
        `Shopify sync updated ${existing.order_number} to ${VISIBILITY_STATUS_LABELS[finalVisibilityState]}${finalSkipReason ? ` (${finalSkipReason})` : ''}.`,
        {
          previousVisibility: currentVisibility,
          visibilityState: finalVisibilityState,
          shopifyFulfillmentStatus: fulfillmentStatus,
          skipReason: finalSkipReason,
        },
        now,
      );
    }

    return {
      order: enrichOrderById(db, existing.id),
      created: false,
      changed: true,
    };
  });

  if (result.changed) {
    const hub = getRealtimeHub(db);
    hub.markActivity();
    hub.emit(result.created ? 'order.created' : 'order.updated', { order: result.order });
  }
  return result;
}

export function enrollShopifyOrderInWhatsApp(
  db: DatabaseSync,
  orderId: string,
  config: AppConfig = loadConfig(),
  options: { skipFlush?: boolean; nextReminderAtNull?: boolean } = {},
): { enrolled: boolean; order: OrderRecord; message: MessageRecord | null } {
  const result = runInTransaction(db, () => {
    const orderRow = getOrderRowOrThrow(db, orderId);
    const existingPrompt = db
      .prepare(
        `SELECT * FROM messages
         WHERE order_id = ? AND direction = 'OUTBOUND' AND template_name = 'order_confirmation_v1'
         LIMIT 1`,
      )
      .get(orderId) as unknown as MessageRow | undefined;

    if (
      existingPrompt ||
      orderRow.attempts_count > 0 ||
      !orderRow.phone ||
      orderRow.whatsapp_opt_in !== 1 ||
      orderRow.payment_method !== 'COD' ||
      orderRow.confirmation_status === 'CANCELLED' ||
      orderRow.confirmation_status === 'CUSTOMER_CONFIRMED' ||
      orderRow.confirmation_status === 'OPTED_OUT' ||
      orderRow.visibility_state === 'PREPAID' ||
      orderRow.shopify_fulfillment_status === 'ON_HOLD'
    ) {
      return {
        enrolled: false,
        order: enrichOrderById(db, orderId),
        message: null,
      };
    }

    const nowDate = getNowDate(db);
    const now = nowDate.toISOString();
    const timings = getTimingSettings(db, config.defaultTimings);
    const nextReminderAt = options.nextReminderAtNull
      ? null
      : addMinutesIso(nowDate, timings.reminder1DelayMinutes);
    const items = JSON.parse(orderRow.items_json) as OrderItem[];
    const buttons = buildConfirmationButtons(orderRow.id, orderRow.action_token);
    const body = buildConfirmationMessageBody({
      orderNumber: orderRow.order_number,
      customerName: orderRow.customer_name,
      items,
      amountInr: orderRow.amount_inr,
      paymentMethod: orderRow.payment_method,
      attemptNumber: 1,
    });

    const msgId = generateId('msg');
    const staged = Boolean(config.stagingRecipient);
    const externalMessageId = staged ? null : `wamid.demo.${msgId}`;
    const deliveryStatus: DeliveryStatus = staged ? 'QUEUED' : 'SENT';
    const sentAt = staged ? null : now;

    db.prepare(
      `UPDATE orders
       SET confirmation_status = 'AWAITING_CONFIRMATION',
           visibility_state = 'AWAITING_CONFIRMATION',
           needs_action = 0,
           action_reason = NULL,
           skip_reason = NULL,
           attempts_count = 1,
           reminders_stopped = 0,
           next_reminder_at = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(nextReminderAt, now, orderId);

    db.prepare(
      `INSERT INTO messages (
        id, order_id, direction, channel, template_name, body, buttons_json, action_token,
        delivery_status, sent_at, delivered_at, read_at, failed_at, failure_reason, external_message_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      msgId,
      orderId,
      'OUTBOUND',
      'WHATSAPP',
      'order_confirmation_v1',
      body,
      JSON.stringify(buttons),
      orderRow.action_token,
      deliveryStatus,
      sentAt,
      null,
      null,
      null,
      null,
      externalMessageId,
      now,
    );

    insertTimelineEvent(
      db,
      orderId,
      'WHATSAPP_MESSAGE_SENT',
      'SYSTEM',
      staged
        ? `Queued WhatsApp order confirmation request (attempt 1/3) for ${orderRow.phone}.`
        : `Sent WhatsApp order confirmation request (attempt 1/3) to ${orderRow.phone}.`,
      { messageId: msgId, attemptNumber: 1, deliveryStatus, nextReminderAt },
      now,
    );

    const msgRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(msgId) as unknown as MessageRow;
    return {
      enrolled: true,
      order: enrichOrderById(db, orderId),
      message: mapMessageRow(msgRow),
    };
  });

  if (result.enrolled && result.message) {
    const hub = getRealtimeHub(db);
    hub.markActivity();
    hub.emit('order.updated', { order: result.order });
    hub.emit('message.created', { orderId: result.order.id, message: result.message });
    if (result.message.deliveryStatus === 'QUEUED' && !options.skipFlush) {
      hub.requestFlush();
    }
  }
  return result;
}
