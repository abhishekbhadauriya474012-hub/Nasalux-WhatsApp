import type { DatabaseSync } from 'node:sqlite';
import { runInTransaction } from '../db.ts';
import {
  enrollShopifyOrderInWhatsApp,
  HELP_ACK,
  ORDER_CONFIRMED_ACK,
  upsertShopifyDashboardOrder,
} from '../orderService.ts';
import { getClockState, getTimingSettings } from '../clockService.ts';
import { getRealtimeHub } from '../realtime.ts';
import type { AppConfig, OrderRecord } from '../types.ts';
import type { ShopifySync } from './shopifySync.ts';
import { classify, resolveOrderPhone } from './shopifyDryRun.ts';
import { safeProblem } from './shopifyClient.ts';

const prompts = ['order_confirmation_v1', 'order_confirmation_reminder_1', 'order_confirmation_final_v1'];
const VISIBILITY_CUTOFF_KEY = 'shopify_visibility_cutoff';
const VISIBILITY_STATUS_TEXT: Record<string, string> = {
  CONFIRMED: 'Confirmed',
  CUSTOMER_SUPPORT: 'Customer support',
  NEEDS_ACTION: 'Needs action',
  ON_HOLD: 'On hold',
  AUTOMATION_OFF: 'Automation Off',
  CANCELLED: 'Cancelled',
  PREPAID: 'Prepaid',
  OPTED_OUT: 'Opted out',
};

interface VisibilityCutoff {
  cutoff: number;
  anchoredTo1304: boolean;
}

export function codAutomation(db: DatabaseSync, config: AppConfig, reader: ShopifySync, now = Date.now) {
  let closed = false;
  let cleanAt = 0;
  let issue = '';
  const checked = new Map<string, string>();
  const state = () =>
    db.prepare('SELECT enabled_since AS since, generation FROM cod_switch WHERE singleton=1').get() as {
      since: number;
      generation: number;
    };
  const current = (generation: number) => {
    const s = state();
    return !closed && s.since > 0 && s.generation === generation;
  };
  function ready() {
    const timing = getTimingSettings(db, config.defaultTimings);
    return (
      !closed &&
      config.mode === 'live' &&
      !!config.verifiedSender &&
      config.dashboardAuth.enabled &&
      !!config.meta.accessToken &&
      !!config.meta.appSecret &&
      !!config.meta.templateName &&
      reader.fresh() &&
      cleanAt > 0 &&
      now() - cleanAt < 90_000 &&
      getClockState(db).mode === 'real' &&
      timing.reminder1DelayMinutes === 120 &&
      timing.reminder2DelayMinutes === 240
    );
  }
  function status() {
    const s = state();
    return { enabled: s.since > 0, since: s.since, version: s.generation, ready: ready(), issue };
  }
  function change(enabled: boolean, version: number) {
    return runInTransaction(db, () => {
      const s = state();
      if (version !== s.generation || (enabled && !ready())) return null;
      if (enabled === (s.since > 0)) return status();
      db.prepare('UPDATE cod_switch SET enabled_since=?,generation=generation+1 WHERE singleton=1').run(
        enabled ? now() : 0,
      );
      if (!enabled) {
        db.exec(`UPDATE orders SET reminders_stopped=1,next_reminder_at=NULL
          WHERE id IN (SELECT order_id FROM cod_orders);
          INSERT OR IGNORE INTO staging_claims(message_id,outcome)
          SELECT id,'suppressed' FROM messages WHERE order_id IN (SELECT order_id FROM cod_orders)
          AND direction='OUTBOUND' AND delivery_status='QUEUED' AND template_name<>'owner_manual_reply';
          UPDATE orders SET visibility_state='AUTOMATION_OFF', skip_reason='Automation OFF'
          WHERE attempts_count=0 AND confirmation_status='ON_HOLD'
            AND needs_action=0 AND (shopify_fulfillment_status IS NULL OR shopify_fulfillment_status<>'ON_HOLD')
            AND visibility_state NOT IN ('PREPAID','CANCELLED','OPTED_OUT');`);
      }
      checked.clear();
      issue = '';
      return status();
    });
  }
  const optedOutPhone = (phone: string) =>
    Boolean(
      phone &&
        db
          .prepare(
            `SELECT 1 FROM cod_opt_out WHERE phone=? UNION ALL
             SELECT 1 FROM orders WHERE phone=? AND confirmation_status='OPTED_OUT' LIMIT 1`,
          )
          .get(phone, phone),
    );
  const blocked = (phone: string) =>
    !phone || phone === config.verifiedSender || phone === config.stagingRecipient || optedOutPhone(phone);
  const knownEnrolled = (gid: string) =>
    !!db.prepare(`SELECT 1 FROM cod_orders WHERE shopify_id=? LIMIT 1`).get(gid);

  function ensureVisibilityCutoff(): VisibilityCutoff {
    const row = db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(VISIBILITY_CUTOFF_KEY) as
      | { value_json: string }
      | undefined;
    let stored: VisibilityCutoff | null = null;
    if (row?.value_json) {
      try {
        const parsed = JSON.parse(row.value_json) as Partial<VisibilityCutoff>;
        if (typeof parsed.cutoff === 'number' && Number.isFinite(parsed.cutoff)) {
          stored = { cutoff: parsed.cutoff, anchoredTo1304: Boolean(parsed.anchoredTo1304) };
        }
      } catch {
        stored = null;
      }
    }

    const anchor1304 = reader.findSummaryByName('#1304');
    if (anchor1304) {
      if (!stored || !stored.anchoredTo1304 || stored.cutoff !== anchor1304.created) {
        const updated: VisibilityCutoff = { cutoff: anchor1304.created, anchoredTo1304: true };
        db.prepare(
          `INSERT INTO app_settings (key, value_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        ).run(VISIBILITY_CUTOFF_KEY, JSON.stringify(updated), new Date(now()).toISOString());
        return updated;
      }
      return stored;
    }

    if (stored) return stored;

    const initial: VisibilityCutoff = { cutoff: now(), anchoredTo1304: false };
    db.prepare(
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(VISIBILITY_CUTOFF_KEY, JSON.stringify(initial), new Date(now()).toISOString());
    return initial;
  }

  async function ingest() {
    const workerOffline = cleanAt > 0 && now() - cleanAt >= 90_000;
    if (closed || !reader.fresh() || workerOffline) return;
    issue = '';
    const sStart = state();
    const readyAtStart = ready();
    const { cutoff } = ensureVisibilityCutoff();
    const candidates = reader.visibilitySummaries(cutoff, ['#1304']);
    const present = new Set(candidates.map((o) => o.id));
    for (const id of checked.keys()) {
      if (!present.has(id)) checked.delete(id);
    }

    for (const c of candidates) {
      if (closed || !reader.fresh()) return;
      if (c.name === '#1301' || !c.name.trim() || c.created > now()) continue;

      const localRow = db
        .prepare('SELECT id, attempts_count, visibility_state FROM orders WHERE shopify_order_id = ? OR order_number = ? LIMIT 1')
        .get(c.id, c.name) as { id: string; attempts_count: number; visibility_state: string | null } | undefined;

      if (c.test && !localRow) continue;
      if (!c.cod && !localRow) continue;

      const sLoop = state();
      const stageKey = !localRow
        ? 'new'
        : localRow.attempts_count > 0
          ? 'enrolled'
          : readyAtStart
            ? 'ready'
            : 'unready';
      const cacheKey = `${c.updated}:${sLoop.since}:${stageKey}`;
      if (checked.get(c.id) === cacheKey) continue;

      try {
        const { order, phones, consent, items, customerName } = await reader.codDetails(c.id);
        if (closed || !reader.fresh()) return;
        if (order.id !== c.id || order.name !== c.name || order.created !== c.created || order.updated !== c.updated) {
          continue;
        }
        if (order.test && !localRow) {
          checked.set(c.id, cacheKey);
          continue;
        }

        const sNow = state();
        const automationEnabled = sNow.since > 0;
        const readyNow = ready();
        const phoneResolution = resolveOrderPhone(phones);
        const hasPhone = Boolean(phoneResolution.phone);
        const normalizedPhone = phoneResolution.phone;
        const isOptedOut = hasPhone ? optedOutPhone(normalizedPhone) : false;
        const isPhoneBlocked = hasPhone ? blocked(normalizedPhone) : true;
        const whatsappOptIn = consent === 'Yes';
        const isPaid = !order.cod || order.financial === 'PAID';
        const paymentMethod = isPaid ? 'PREPAID' : 'COD';
        const isAnchor1304 = order.name === '#1304';
        const classification = classify(order);

        let eligibilityReason: string | null = null;
        if (order.cancelled) {
          eligibilityReason = 'Cancelled in Shopify';
        } else if (!order.cod || classification === 'Prepaid' || order.financial === 'PAID') {
          eligibilityReason = 'Converted to prepaid';
        } else if (order.fulfillment === 'ON_HOLD') {
          eligibilityReason = 'Shopify ON_HOLD';
        } else if (!hasPhone) {
          eligibilityReason =
            phoneResolution.reason === 'Phone missing'
              ? 'Invalid or missing phone'
              : `Invalid or missing phone (${phoneResolution.reason})`;
        } else if (isOptedOut) {
          eligibilityReason = 'Customer opted out';
        } else if (!whatsappOptIn) {
          eligibilityReason = 'WhatsApp consent missing';
        } else if (!automationEnabled) {
          eligibilityReason = 'Automation OFF';
        } else if (isAnchor1304) {
          eligibilityReason = 'Imported for visibility (WhatsApp not sent)';
        } else if (order.created <= sNow.since) {
          eligibilityReason = 'Pre-automation order — WhatsApp not sent';
        } else if (items.length === 0) {
          eligibilityReason = 'No line items';
        } else if (classification !== 'Preview') {
          eligibilityReason = classification;
        }

        const canEnroll = Boolean(
          automationEnabled &&
            readyNow &&
            !isAnchor1304 &&
            order.created > sNow.since &&
            !order.cancelled &&
            classification === 'Preview' &&
            hasPhone &&
            !isPhoneBlocked &&
            whatsappOptIn &&
            items.length > 0,
        );

        let shouldFlush = false;
        let enrolledNow = false;
        runInTransaction(db, () => {
          const curState = state();
          const alreadyEnrolled = knownEnrolled(c.id);
          const { order: local } = upsertShopifyDashboardOrder(db, {
            shopifyOrderId: c.id,
            orderNumber: c.name,
            customerName: customerName || 'Customer',
            phone: normalizedPhone,
            hasPhone,
            paymentMethod,
            amountInr: Number(order.amount),
            items,
            whatsappOptIn,
            shopifyFulfillmentStatus: order.fulfillment,
            cancelled: order.cancelled,
            shopifyUpdatedAt: new Date(order.updated).toISOString(),
            createdAt: new Date(order.created).toISOString(),
            automationEnabled: curState.since > 0,
            enrolledInAutomation: canEnroll || alreadyEnrolled,
            optedOut: isOptedOut,
            eligibilityReason,
          });

          if (
            canEnroll &&
            current(sStart.generation) &&
            !alreadyEnrolled &&
            !blocked(normalizedPhone) &&
            local.attemptsCount === 0
          ) {
            db.prepare('INSERT INTO cod_orders(shopify_id,order_id,generation,placed) VALUES(?,?,?,?)').run(
              c.id,
              local.id,
              curState.generation,
              c.created,
            );
            // Start the reminder clock only after Meta accepts the first request.
            const enrolled = enrollShopifyOrderInWhatsApp(
              db,
              local.id,
              { ...config, stagingRecipient: normalizedPhone },
              { skipFlush: true, nextReminderAtNull: true },
            );
            enrolledNow = enrolled.enrolled;
            shouldFlush = enrolled.enrolled && enrolled.message?.deliveryStatus === 'QUEUED';
          }
        });

        if (shouldFlush) {
          getRealtimeHub(db).requestFlush();
        }
        const postStage = enrolledNow || (localRow && localRow.attempts_count > 0)
          ? 'enrolled'
          : readyNow
            ? 'ready'
            : 'unready';
        checked.set(c.id, `${c.updated}:${sNow.since}:${postStage}`);
      } catch (e) {
        issue = 'Shopify order check failed (' + safeProblem(e) + '). Retrying.';
      }
    }
  }

  function enrolled(id: string) {
    return db.prepare('SELECT shopify_id AS gid,generation,placed FROM cod_orders WHERE order_id=?').get(id) as
      | { gid: string; generation: number; placed: number }
      | undefined;
  }
  // Never send a cached confirmation without validating the latest Shopify details.
  async function authorize(local: OrderRecord, template: string | null) {
    const entry = enrolled(local.id);
    const phone = local.phone;
    if (!entry || !current(entry.generation) || entry.gid !== local.shopifyOrderId || !phone || blocked(phone))
      return 'stop';
    if (template === HELP_ACK || template === ORDER_CONFIRMED_ACK) return 'send';
    if (template !== prompts[local.attemptsCount - 1] || !template) return 'stop';
    if (!ready()) return 'wait';
    try {
      const { order, phones, consent, items } = await reader.codDetails(entry.gid);
      if (!current(entry.generation) || closed || blocked(phone)) return 'stop';
      if (!ready()) return 'wait';
      if (
        order.id !== entry.gid ||
        order.created !== entry.placed ||
        order.name !== local.orderNumber ||
        order.created <= state().since ||
        order.updated < Date.parse(local.shopifyUpdatedAt ?? '') ||
        consent !== 'Yes' ||
        resolveOrderPhone(phones).phone !== phone ||
        Number(order.amount) !== local.amountInr ||
        JSON.stringify(items) !== JSON.stringify(local.items)
      )
        return 'stop';
      if (order.fulfillment === 'ON_HOLD' && classify({ ...order, fulfillment: 'UNFULFILLED' }) === 'Preview')
        return 'wait';
      return classify(order) === 'Preview' ? 'send' : 'stop';
    } catch (e) {
      issue = 'Waiting for Shopify (' + safeProblem(e) + ').';
      return 'wait';
    }
  }
  function orderStatus(id: string) {
    const row = db
      .prepare(
        `SELECT o.confirmation_status AS state, o.needs_action AS attention,
                o.visibility_state AS visibility,
                (SELECT m.delivery_status FROM messages m WHERE m.order_id=o.id AND m.direction='OUTBOUND'
                 ORDER BY m.rowid DESC LIMIT 1) AS delivery
         FROM orders o
         WHERE o.shopify_order_id=?`,
      )
      .get(id) as
      | {
          state: string;
          attention: number;
          visibility: string | null;
          delivery: string | null;
        }
      | undefined;
    if (!row) return undefined;
    if (row.visibility === 'CANCELLED' || row.state === 'CANCELLED') return VISIBILITY_STATUS_TEXT.CANCELLED;
    if (row.visibility === 'PREPAID') return VISIBILITY_STATUS_TEXT.PREPAID;
    if (row.visibility === 'CUSTOMER_SUPPORT') return VISIBILITY_STATUS_TEXT.CUSTOMER_SUPPORT;
    if (row.visibility === 'CONFIRMED' || row.state === 'CUSTOMER_CONFIRMED') return VISIBILITY_STATUS_TEXT.CONFIRMED;
    if (row.visibility === 'AUTOMATION_OFF') return VISIBILITY_STATUS_TEXT.AUTOMATION_OFF;
    if (row.visibility === 'ON_HOLD') return VISIBILITY_STATUS_TEXT.ON_HOLD;
    if (row.attention || row.visibility === 'NEEDS_ACTION') return VISIBILITY_STATUS_TEXT.NEEDS_ACTION;
    if (row.state !== 'AWAITING_CONFIRMATION') return String(row.state).replaceAll('_', ' ');
    return row.delivery === 'QUEUED' && !state().since ? 'Stopped' : String(row.delivery ?? 'Awaiting');
  }
  reader.onCodCheck(ingest);
  return {
    change,
    status,
    orderStatus,
    enrolled,
    authorize,
    current,
    inbox(clean: boolean) {
      cleanAt = clean ? now() : 0;
    },
    close() {
      closed = true;
      reader.onCodCheck();
    },
  };
}
