import type { DatabaseSync } from 'node:sqlite';
import type { QueueActivityMode, RealtimeHub } from './realtime.ts';
import type { OrderRecord } from './types.ts';

export const MANUAL_OWNER_REPLY_TEMPLATE = 'owner_manual_reply';
export const HELP_ACK_TEMPLATE = 'help_ack_v1';
export const ORDER_CONFIRMED_ACK_TEMPLATE = 'order_confirmed_v1';

export const ACTIVE_POLL_INTERVAL_MS = 2_000;
export const WARM_POLL_INTERVAL_MS = 5_000;
export const IDLE_QUEUE_SHORT_INTERVAL_MS = 30_000;
export const IDLE_QUEUE_LONG_INTERVAL_MS = 60_000;
export const IDLE_DIRECT_INTERVAL_MS = 15_000;
export const ACTIVE_WINDOW_MS = 3 * 60_000;
export const WARM_WINDOW_MS = 15 * 60_000;
export const IDLE_LONG_THRESHOLD_MS = 60 * 60_000;

/**
 * Shared predicate defining outbound messages eligible for automatic flush().
 * Excludes:
 * - non-QUEUED or INBOUND messages
 * - separately managed manual owner replies ('owner_manual_reply')
 * - messages already claimed in staging_claims ('sending', 'accepted', 'review', 'suppressed')
 */
export const ACTIONABLE_OUTBOUND_FLUSH_WHERE = `
  messages.delivery_status = 'QUEUED'
  AND messages.direction = 'OUTBOUND'
  AND COALESCE(messages.template_name, '') != '${MANUAL_OWNER_REPLY_TEMPLATE}'
  AND NOT EXISTS (
    SELECT 1 FROM staging_claims WHERE staging_claims.message_id = messages.id
  )
`;

export interface FlushableOutboundRow {
  id: string;
  order_id: string;
  template_name: string | null;
  body: string;
  created_at: string;
}

export interface OutboundQueueStats {
  pendingCount: number;
  suppressedCount: number;
  manualPendingCount: number;
  claimedQueuedCount: number;
  failedCount: number;
}

export interface NextPollState {
  delayMs: number;
  activityMode: QueueActivityMode;
  hasActionablePending: boolean;
}

export function selectFlushableOutboundMessages(db: DatabaseSync): FlushableOutboundRow[] {
  return db
    .prepare(
      `SELECT id, order_id, template_name, body, created_at
       FROM messages
       WHERE ${ACTIONABLE_OUTBOUND_FLUSH_WHERE}
       ORDER BY rowid`,
    )
    .all() as unknown as FlushableOutboundRow[];
}

export function hasPendingOutboundFlush(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare(`SELECT 1 FROM messages WHERE ${ACTIONABLE_OUTBOUND_FLUSH_WHERE} LIMIT 1`).get(),
  );
}

export function getOutboundQueueStats(db: DatabaseSync): OutboundQueueStats {
  const row = db
    .prepare(
      `SELECT
        COALESCE(SUM(CASE
          WHEN m.delivery_status = 'QUEUED'
           AND COALESCE(m.template_name, '') != '${MANUAL_OWNER_REPLY_TEMPLATE}'
           AND sc.message_id IS NULL
          THEN 1 ELSE 0 END), 0) AS pending_count,
        COALESCE(SUM(CASE
          WHEN m.delivery_status = 'QUEUED'
           AND sc.outcome = 'suppressed'
          THEN 1 ELSE 0 END), 0) AS suppressed_count,
        COALESCE(SUM(CASE
          WHEN m.delivery_status = 'QUEUED'
           AND m.template_name = '${MANUAL_OWNER_REPLY_TEMPLATE}'
           AND sc.message_id IS NULL
          THEN 1 ELSE 0 END), 0) AS manual_pending_count,
        COALESCE(SUM(CASE
          WHEN m.delivery_status = 'QUEUED'
           AND sc.message_id IS NOT NULL
           AND sc.outcome != 'suppressed'
          THEN 1 ELSE 0 END), 0) AS claimed_queued_count,
        COALESCE(SUM(CASE
          WHEN m.delivery_status = 'FAILED'
          THEN 1 ELSE 0 END), 0) AS failed_count
      FROM messages m
      LEFT JOIN staging_claims sc ON sc.message_id = m.id
      WHERE m.direction = 'OUTBOUND'`,
    )
    .get() as
    | {
        pending_count?: number;
        suppressed_count?: number;
        manual_pending_count?: number;
        claimed_queued_count?: number;
        failed_count?: number;
      }
    | undefined;

  return {
    pendingCount: Number(row?.pending_count ?? 0),
    suppressedCount: Number(row?.suppressed_count ?? 0),
    manualPendingCount: Number(row?.manual_pending_count ?? 0),
    claimedQueuedCount: Number(row?.claimed_queued_count ?? 0),
    failedCount: Number(row?.failed_count ?? 0),
  };
}

export function isStagingOutboundEligible(
  order: Pick<
    OrderRecord,
    | 'phone'
    | 'whatsappOptIn'
    | 'needsAction'
    | 'actionReason'
    | 'confirmationStatus'
    | 'confirmationSource'
    | 'remindersStopped'
  >,
  templateName: string | null,
  stagingPhone: string,
): boolean {
  if (order.phone !== stagingPhone || !order.whatsappOptIn) return false;
  if (templateName === MANUAL_OWNER_REPLY_TEMPLATE) return false;
  if (templateName === HELP_ACK_TEMPLATE) {
    return (
      order.needsAction === 1 &&
      order.actionReason === 'CUSTOMER_REQUESTED_HELP' &&
      (order.confirmationStatus === 'ON_HOLD' || order.confirmationStatus === 'CUSTOMER_CONFIRMED')
    );
  }
  if (templateName === ORDER_CONFIRMED_ACK_TEMPLATE) {
    return order.confirmationStatus === 'CUSTOMER_CONFIRMED' && order.confirmationSource === 'WHATSAPP';
  }
  return order.confirmationStatus === 'AWAITING_CONFIRMATION' && !order.remindersStopped;
}

export function computeNextPollState(params: {
  db: DatabaseSync;
  useQueue: boolean;
  cycleErrors: number;
  queueConsecutiveErrors: number;
  backlogCount: number;
  lastActiveMs: number;
  nowMs: number;
}): NextPollState {
  const errCount = params.useQueue
    ? Math.max(params.cycleErrors, params.queueConsecutiveErrors)
    : params.cycleErrors;
  const hasActionablePending = hasPendingOutboundFlush(params.db);

  if (errCount > 0) {
    const backoffMs = Math.min(60_000, 5000 * Math.pow(2, Math.min(errCount - 1, 4)));
    return { delayMs: backoffMs, activityMode: 'backoff', hasActionablePending };
  }

  const idleMs = Math.max(0, params.nowMs - params.lastActiveMs);
  if (hasActionablePending || params.backlogCount > 0 || idleMs < ACTIVE_WINDOW_MS) {
    return { delayMs: ACTIVE_POLL_INTERVAL_MS, activityMode: 'active', hasActionablePending };
  }
  if (idleMs < WARM_WINDOW_MS) {
    return { delayMs: WARM_POLL_INTERVAL_MS, activityMode: 'warm', hasActionablePending };
  }
  const idleDelay = params.useQueue
    ? idleMs < IDLE_LONG_THRESHOLD_MS
      ? IDLE_QUEUE_SHORT_INTERVAL_MS
      : IDLE_QUEUE_LONG_INTERVAL_MS
    : IDLE_DIRECT_INTERVAL_MS;
  return { delayMs: idleDelay, activityMode: 'idle', hasActionablePending };
}

export interface StagingPollerDeps {
  db: DatabaseSync;
  hub: RealtimeHub;
  useQueue: boolean;
  tick: () => Promise<void>;
  flush: () => Promise<void>;
  now?: () => number;
  onError?: (err: unknown) => void;
}

export function createStagingPoller(deps: StagingPollerDeps) {
  const now = deps.now ?? (() => Date.now());
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastActiveMs = now();
  let cycleErrors = 0;

  function computeNextPoll(): NextPollState {
    return computeNextPollState({
      db: deps.db,
      useQueue: deps.useQueue,
      cycleErrors,
      queueConsecutiveErrors: deps.hub.queue.consecutiveErrors,
      backlogCount: deps.hub.queue.backlogCount,
      lastActiveMs,
      nowMs: now(),
    });
  }

  function scheduleNext(overrideDelayMs?: number): NextPollState {
    const next = computeNextPoll();
    if (stopped) return next;
    if (timer) clearTimeout(timer);
    const delayMs = overrideDelayMs ?? next.delayMs;
    deps.hub.queue.currentIntervalMs = delayMs;
    deps.hub.queue.activityMode = next.activityMode;
    timer = setTimeout(() => {
      void cycle();
    }, delayMs);
    return next;
  }

  async function cycle(): Promise<void> {
    if (stopped) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      await deps.tick();
      cycleErrors = 0;
      if (deps.hub.queue.backlogCount > 0) {
        lastActiveMs = now();
      }
    } catch (err) {
      cycleErrors += 1;
      deps.onError?.(err);
    } finally {
      scheduleNext();
    }
  }

  deps.hub.onFlushRequested(() => {
    lastActiveMs = now();
    void deps.flush().catch(() => {});
    if (!stopped) scheduleNext();
  });

  deps.hub.onActivity(() => {
    const wasNotActive = deps.hub.queue.activityMode !== 'active';
    lastActiveMs = now();
    if (!stopped && wasNotActive) scheduleNext();
  });

  function start(): void {
    if (stopped) return;
    if (deps.useQueue) {
      void cycle();
    } else {
      scheduleNext();
    }
  }

  function stop(): void {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    deps.hub.onFlushRequested(null);
    deps.hub.onActivity(null);
  }

  return {
    start,
    stop,
    cycle,
    scheduleNext,
    computeNextPoll,
    getState: () => ({
      stopped,
      cycleErrors,
      lastActiveMs,
    }),
  };
}
