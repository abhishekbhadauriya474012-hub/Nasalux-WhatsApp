import type { DatabaseSync } from 'node:sqlite';
import { getClockState, getNowDate, getTimingSettings } from './clockService.ts';
import { runInTransaction } from './db.ts';
import {
  addMinutesIso,
  buildConfirmationButtons,
  buildConfirmationMessageBody,
  insertTimelineEvent,
  type OrderRow,
} from './orderService.ts';
import type {
  AppConfig,
  OrderItem,
  SchedulerTickAction,
  SchedulerTickResult,
} from './types.ts';
import { generateId } from './utils.ts';

export function runSchedulerTick(db: DatabaseSync, config: AppConfig): SchedulerTickResult {
  const nowDate = getNowDate(db);
  const nowIso = nowDate.toISOString();
  const timings = getTimingSettings(db, config.defaultTimings);

  const dueRows = db
    .prepare(
      `SELECT id FROM orders
       WHERE confirmation_status = 'AWAITING_CONFIRMATION'
         AND reminders_stopped = 0
         AND attempts_count IN (1, 2)
         AND whatsapp_opt_in = 1
         AND next_reminder_at IS NOT NULL
         AND next_reminder_at <= ?
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.order_id=orders.id
           AND m.delivery_status='QUEUED' AND m.template_name IN
             ('order_confirmation_v1','order_confirmation_reminder_1','order_confirmation_final_v1')
           AND NOT EXISTS (SELECT 1 FROM staging_claims sc WHERE sc.message_id=m.id))
       ORDER BY next_reminder_at ASC, rowid ASC`,
    )
    .all(nowIso) as Array<{ id: string }>;

  const actions: SchedulerTickAction[] = [];

  for (const { id: orderId } of dueRows) {
    const action = runInTransaction(db, (): SchedulerTickAction | null => {
      const orderRow = db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(orderId) as unknown as OrderRow | undefined;

      // Recheck current order state immediately before sending
      if (
        !orderRow ||
        orderRow.confirmation_status !== 'AWAITING_CONFIRMATION' ||
        orderRow.reminders_stopped !== 0 ||
        orderRow.whatsapp_opt_in !== 1 ||
        !orderRow.phone ||
        !orderRow.next_reminder_at ||
        orderRow.next_reminder_at > nowIso
      ) {
        return null;
      }

      if (orderRow.attempts_count !== 1 && orderRow.attempts_count !== 2) return null;
      const nextAttempt = orderRow.attempts_count + 1;
      const nextReminderAt = nextAttempt === 2
        ? addMinutesIso(nowDate, Math.max(1, timings.reminder2DelayMinutes - timings.reminder1DelayMinutes))
        : null;

      const items = JSON.parse(orderRow.items_json) as OrderItem[];
      const body = buildConfirmationMessageBody({
        orderNumber: orderRow.order_number,
        customerName: orderRow.customer_name,
        items,
        amountInr: orderRow.amount_inr,
        paymentMethod: orderRow.payment_method,
        attemptNumber: nextAttempt,
      });
      const buttons = buildConfirmationButtons(orderRow.id, orderRow.action_token);
      const msgId = generateId('msg');
      const staged = Boolean(config.stagingRecipient);
      const externalMessageId = staged ? null : `wamid.demo.${msgId}`;
      const templateName =
        nextAttempt === 2 ? 'order_confirmation_reminder_1' : 'order_confirmation_final_v1';

      db.prepare(
        `UPDATE orders
         SET attempts_count = ?,
             next_reminder_at = ?,
             reminders_stopped = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(nextAttempt, nextReminderAt, nextAttempt === 3 && !staged ? 1 : 0, nowIso, orderRow.id);

      db.prepare(
        `INSERT INTO messages (
          id, order_id, direction, channel, template_name, body, buttons_json, action_token,
          delivery_status, sent_at, external_message_id, created_at
        ) VALUES (?, ?, 'OUTBOUND', 'WHATSAPP', ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        msgId,
        orderRow.id,
        templateName,
        body,
        JSON.stringify(buttons),
        orderRow.action_token,
        staged ? 'QUEUED' : 'SENT',
        staged ? null : nowIso,
        externalMessageId,
        nowIso,
      );

      insertTimelineEvent(
        db,
        orderRow.id,
        staged ? 'WHATSAPP_QUEUED' : 'WHATSAPP_REMINDER_SENT',
        'SYSTEM',
        `${staged ? 'Queued' : 'Sent'} WhatsApp reminder #${nextAttempt}/3 to ${orderRow.phone}. ${nextReminderAt ? 'Final reminder scheduled at ' + nextReminderAt + '.' : 'No further reminders scheduled.'}`,
        { messageId: msgId, attempt: nextAttempt, nextReminderAt },
        nowIso,
      );

      return {
        orderId: orderRow.id,
        orderNumber: orderRow.order_number,
        action: nextAttempt === 2 ? 'REMINDER_2_SENT' : 'REMINDER_3_SENT',
        attemptsCount: nextAttempt,
      };
    });
    if (action) actions.push(action);
  }

  return {
    clock: getClockState(db),
    processedOrders: actions.length,
    remindersSent: actions.length,
    holdsTriggered: 0,
    alertsCreated: 0,
    actions,
  };
}

export function startBackgroundScheduler(
  db: DatabaseSync,
  config: AppConfig,
  intervalMs = 5000,
): { stop: () => void } {
  let running = false;

  const tickSafely = () => {
    if (running) return;
    running = true;
    try {
      runSchedulerTick(db, config);
    } catch (err) {
      console.error('[nasalux-whatsapp] Scheduler tick error:', err);
    } finally {
      running = false;
    }
  };

  // Startup recovery pass
  tickSafely();

  const timer = setInterval(tickSafely, intervalMs);
  timer.unref();

  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}
