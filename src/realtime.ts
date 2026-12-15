import type { Request, Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { getOutboundQueueStats } from './outboundQueue.ts';
import { generateId, nowIso } from './utils.ts';

export type QueueMode = 'local' | 'cloudflare_queue' | 'webhook_direct';
export type QueueHealth = 'idle' | 'healthy' | 'degraded' | 'offline';
export type QueueActivityMode = 'active' | 'warm' | 'idle' | 'backoff';

export interface QueueTelemetry {
  mode: QueueMode;
  health: QueueHealth;
  currentIntervalMs: number;
  activityMode: QueueActivityMode;
  lastPollAt: string | null;
  lastSuccessSyncAt: string | null;
  lastWebhookReceivedAt: string | null;
  consecutiveErrors: number;
  lastError: string | null;
  totalPullRequests: number;
  emptyPullRequests: number;
  messagesPulled: number;
  backlogCount: number;
}

export interface LatencyTraceInput {
  orderId?: string | null;
  messageId?: string | null;
  traceType: string;
  metaRttMs?: number | null;
  dbTxMs?: number | null;
  queueWaitMs?: number | null;
  edgeToLocalMs?: number | null;
  externalDeliveryMs?: number | null;
  totalLocalMs?: number | null;
  createdAt?: string;
}

export interface LatencyTraceRow {
  id: string;
  order_id: string | null;
  message_id: string | null;
  trace_type: string;
  meta_rtt_ms: number | null;
  db_tx_ms: number | null;
  queue_wait_ms: number | null;
  edge_to_local_ms: number | null;
  external_delivery_ms: number | null;
  total_local_ms: number | null;
  created_at: string;
}

interface BufferedEvent {
  id: number;
  event: string;
  payload: string;
}

interface SseClient {
  id: string;
  res: Response;
  heartbeat: ReturnType<typeof setInterval>;
}

const MAX_BUFFER_SIZE = 250;
const HEARTBEAT_INTERVAL_MS = 15_000;

export class RealtimeHub {
  readonly startedAtMs = Date.now();
  private nextEventId = 1;
  private buffer: BufferedEvent[] = [];
  private clients = new Set<SseClient>();
  private lastBroadcastAt: string | null = null;
  private flushListener: (() => void) | null = null;
  private activityListener: (() => void) | null = null;

  readonly queue: QueueTelemetry = {
    mode: 'local',
    health: 'idle',
    currentIntervalMs: 3000,
    activityMode: 'idle',
    lastPollAt: null,
    lastSuccessSyncAt: null,
    lastWebhookReceivedAt: null,
    consecutiveErrors: 0,
    lastError: null,
    totalPullRequests: 0,
    emptyPullRequests: 0,
    messagesPulled: 0,
    backlogCount: 0,
  };

  get connectedClients(): number {
    return this.clients.size;
  }

  get lastEventId(): number {
    return this.nextEventId - 1;
  }

  getRealtimeSummary() {
    return {
      transport: 'sse' as const,
      connectedClients: this.clients.size,
      lastEventId: this.lastEventId,
      lastBroadcastAt: this.lastBroadcastAt,
    };
  }

  onFlushRequested(fn: (() => void) | null): void {
    this.flushListener = fn;
  }

  onActivity(fn: (() => void) | null): void {
    this.activityListener = fn;
  }

  markActivity(): void {
    this.activityListener?.();
  }

  requestFlush(): void {
    this.markActivity();
    this.flushListener?.();
  }

  emit(event: string, data: unknown): number {
    const id = this.nextEventId++;
    const payload = JSON.stringify(data);
    this.buffer.push({ id, event, payload });
    if (this.buffer.length > MAX_BUFFER_SIZE) {
      this.buffer.shift();
    }
    this.lastBroadcastAt = nowIso();

    const chunk = `id: ${id}\nevent: ${event}\ndata: ${payload}\n\n`;
    for (const client of this.clients) {
      try {
        client.res.write(chunk);
      } catch {
        this.removeClient(client);
      }
    }
    return id;
  }

  subscribe(req: Request, res: Response): void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const clientId = generateId('sse');
    const rawSince =
      (typeof req.headers['last-event-id'] === 'string' && req.headers['last-event-id']) ||
      (typeof req.query.sinceId === 'string' && req.query.sinceId) ||
      '';
    const parsedSince = rawSince.trim() ? Number(rawSince.trim()) : null;

    const connectedPayload = JSON.stringify({
      clientId,
      lastEventId: this.lastEventId,
      serverTimeUtc: nowIso(),
    });
    res.write(`event: connected\ndata: ${connectedPayload}\n\n`);

    if (parsedSince !== null && Number.isInteger(parsedSince) && parsedSince >= 0) {
      const oldestId = this.buffer.length > 0 ? this.buffer[0].id : this.nextEventId;
      if (parsedSince < this.lastEventId) {
        if (this.buffer.length > 0 && parsedSince >= oldestId - 1) {
          for (const evt of this.buffer) {
            if (evt.id > parsedSince) {
              res.write(`id: ${evt.id}\nevent: ${evt.event}\ndata: ${evt.payload}\n\n`);
            }
          }
        } else {
          res.write(
            `event: resync\ndata: ${JSON.stringify({
              reason: 'buffer_overflow',
              lastEventId: this.lastEventId,
              serverTimeUtc: nowIso(),
            })}\n\n`,
          );
        }
      }
    }

    const heartbeat = setInterval(() => {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        this.removeClient(client);
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();

    const client: SseClient = { id: clientId, res, heartbeat };
    this.clients.add(client);

    const cleanup = () => this.removeClient(client);
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  private removeClient(client: SseClient): void {
    if (!this.clients.has(client)) return;
    clearInterval(client.heartbeat);
    this.clients.delete(client);
  }

  closeAll(): void {
    for (const client of [...this.clients]) {
      clearInterval(client.heartbeat);
      try {
        client.res.end();
      } catch {
        // ignore
      }
      this.clients.delete(client);
    }
  }
}

const hubsByDb = new WeakMap<DatabaseSync, RealtimeHub>();

export function getRealtimeHub(db: DatabaseSync): RealtimeHub {
  let hub = hubsByDb.get(db);
  if (!hub) {
    hub = new RealtimeHub();
    hubsByDb.set(db, hub);
  }
  return hub;
}

function roundMs(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
}

export function recordLatencyTrace(db: DatabaseSync, input: LatencyTraceInput): void {
  try {
    db.prepare(
      `INSERT INTO latency_traces (
        id, order_id, message_id, trace_type,
        meta_rtt_ms, db_tx_ms, queue_wait_ms, edge_to_local_ms, external_delivery_ms, total_local_ms,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      generateId('trc'),
      input.orderId ?? null,
      input.messageId ?? null,
      input.traceType,
      roundMs(input.metaRttMs),
      roundMs(input.dbTxMs),
      roundMs(input.queueWaitMs),
      roundMs(input.edgeToLocalMs),
      roundMs(input.externalDeliveryMs),
      roundMs(input.totalLocalMs),
      input.createdAt ?? nowIso(),
    );
  } catch {
    // Telemetry should never break core order processing
  }
}

function summarizeSeries(values: number[]): {
  avg: number | null;
  p50: number | null;
  p95: number | null;
} {
  if (values.length === 0) {
    return { avg: null, p50: null, p95: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p50Idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.5));
  const p95Idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95));
  return {
    avg: roundMs(sum / sorted.length),
    p50: roundMs(sorted[p50Idx]),
    p95: roundMs(sorted[p95Idx]),
  };
}

export function getPerfDiagnostics(db: DatabaseSync) {
  const hub = getRealtimeHub(db);
  const msgStats = getOutboundQueueStats(db);

  const recentRows = db
    .prepare(
      `SELECT id, order_id, message_id, trace_type, meta_rtt_ms, db_tx_ms, queue_wait_ms,
              edge_to_local_ms, external_delivery_ms, total_local_ms, created_at
       FROM latency_traces
       ORDER BY created_at DESC, rowid DESC
       LIMIT 200`,
    )
    .all() as unknown as LatencyTraceRow[];

  const localVals: number[] = [];
  const metaVals: number[] = [];
  const extVals: number[] = [];
  const edgeVals: number[] = [];

  for (const r of recentRows) {
    const local = r.total_local_ms ?? r.db_tx_ms;
    if (typeof local === 'number' && Number.isFinite(local)) localVals.push(local);
    if (typeof r.meta_rtt_ms === 'number' && Number.isFinite(r.meta_rtt_ms)) metaVals.push(r.meta_rtt_ms);
    if (typeof r.external_delivery_ms === 'number' && Number.isFinite(r.external_delivery_ms)) {
      extVals.push(r.external_delivery_ms);
    }
    if (typeof r.edge_to_local_ms === 'number' && Number.isFinite(r.edge_to_local_ms)) {
      edgeVals.push(r.edge_to_local_ms);
    }
  }

  const localStats = summarizeSeries(localVals);
  const metaStats = summarizeSeries(metaVals);
  const extStats = summarizeSeries(extVals);
  const edgeStats = summarizeSeries(edgeVals);

  return {
    ok: true,
    serverTimeUtc: nowIso(),
    uptimeSeconds: Math.floor((Date.now() - hub.startedAtMs) / 1000),
    realtime: hub.getRealtimeSummary(),
    queue: { ...hub.queue },
    messages: msgStats,
    latency: {
      sampleCount: recentRows.length,
      avgLocalProcessingMs: localStats.avg,
      p50LocalProcessingMs: localStats.p50,
      p95LocalProcessingMs: localStats.p95,
      avgMetaApiRttMs: metaStats.avg,
      p50MetaApiRttMs: metaStats.p50,
      p95MetaApiRttMs: metaStats.p95,
      avgExternalDeliveryMs: extStats.avg,
      avgEdgeToLocalMs: edgeStats.avg,
      recentTraces: recentRows.slice(0, 20).map((r) => ({
        id: r.id,
        orderId: r.order_id,
        messageId: r.message_id,
        traceType: r.trace_type,
        metaRttMs: r.meta_rtt_ms,
        dbTxMs: r.db_tx_ms,
        queueWaitMs: r.queue_wait_ms,
        edgeToLocalMs: r.edge_to_local_ms,
        externalDeliveryMs: r.external_delivery_ms,
        totalLocalMs: r.total_local_ms,
        createdAt: r.created_at,
      })),
    },
  };
}

function diffMs(startIso: string | null, endIso: string | null): number | null {
  if (!startIso || !endIso) return null;
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, Math.round(end - start));
}

export function getOrderDiagnostics(db: DatabaseSync, orderId: string) {
  const hub = getRealtimeHub(db);
  const orderRow = db
    .prepare('SELECT created_at, updated_at FROM orders WHERE id = ?')
    .get(orderId) as { created_at: string; updated_at: string } | undefined;
  if (!orderRow) return null;

  const msgs = db
    .prepare(
      `SELECT id, direction, template_name, delivery_status, sent_at, delivered_at, created_at
       FROM messages
       WHERE order_id = ?
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(orderId) as Array<{
    id: string;
    direction: string;
    template_name: string | null;
    delivery_status: string;
    sent_at: string | null;
    delivered_at: string | null;
    created_at: string;
  }>;

  const firstPrompt = msgs.find(
    (m) =>
      m.direction === 'OUTBOUND' &&
      (m.template_name === 'order_confirmation_v1' || m.template_name === 'order_confirmation_reminder_1'),
  );
  const firstInbound = msgs.find((m) => m.direction === 'INBOUND');
  const receipt = msgs.find(
    (m) => m.direction === 'OUTBOUND' && m.template_name === 'order_confirmed_v1',
  );

  const traceRows = db
    .prepare(
      `SELECT trace_type, meta_rtt_ms, queue_wait_ms, edge_to_local_ms
       FROM latency_traces
       WHERE order_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 10`,
    )
    .all(orderId) as Array<{
    trace_type: string;
    meta_rtt_ms: number | null;
    queue_wait_ms: number | null;
    edge_to_local_ms: number | null;
  }>;

  const lastMetaTrace = traceRows.find((t) => typeof t.meta_rtt_ms === 'number');
  const lastEdgeTrace = traceRows.find((t) => typeof t.edge_to_local_ms === 'number');

  const orderCreatedAt = orderRow.created_at;
  const firstSendQueuedAt = firstPrompt?.created_at ?? null;
  const firstSendAcceptedAt = firstPrompt?.sent_at ?? null;
  const firstDeliveredAt = firstPrompt?.delivered_at ?? null;
  const customerActionAt = firstInbound?.created_at ?? null;
  const receiptQueuedAt = receipt?.created_at ?? null;
  const receiptAcceptedAt = receipt?.sent_at ?? null;
  const receiptDeliveredAt = receipt?.delivered_at ?? null;

  return {
    orderCreatedAt,
    firstSendQueuedAt,
    firstSendAcceptedAt,
    firstDeliveredAt,
    customerActionAt,
    receiptQueuedAt,
    receiptAcceptedAt,
    receiptDeliveredAt,
    durationsMs: {
      orderToMetaAcceptMs: diffMs(orderCreatedAt, firstSendAcceptedAt),
      metaAcceptToDeliveredMs: diffMs(firstSendAcceptedAt, firstDeliveredAt),
      customerTapToLocalProcessMs: lastEdgeTrace?.edge_to_local_ms ?? null,
      localProcessToReceiptAcceptMs: diffMs(receiptQueuedAt, receiptAcceptedAt),
      receiptAcceptToDeliveredMs: diffMs(receiptAcceptedAt, receiptDeliveredAt),
    },
    lastQueueDrainMs: lastEdgeTrace?.edge_to_local_ms ?? null,
    lastMetaApiMs: lastMetaTrace?.meta_rtt_ms ?? null,
    sseConnectedClients: hub.connectedClients,
  };
}

export function emitDiagnosticsUpdate(db: DatabaseSync): void {
  const hub = getRealtimeHub(db);
  if (hub.connectedClients === 0) return;
  const perf = getPerfDiagnostics(db);
  hub.emit('diagnostics.updated', {
    serverTimeUtc: perf.serverTimeUtc,
    realtime: perf.realtime,
    queue: perf.queue,
    messages: perf.messages,
    latency: {
      sampleCount: perf.latency.sampleCount,
      avgLocalProcessingMs: perf.latency.avgLocalProcessingMs,
      p50LocalProcessingMs: perf.latency.p50LocalProcessingMs,
      p95LocalProcessingMs: perf.latency.p95LocalProcessingMs,
      avgMetaApiRttMs: perf.latency.avgMetaApiRttMs,
      p50MetaApiRttMs: perf.latency.p50MetaApiRttMs,
      p95MetaApiRttMs: perf.latency.p95MetaApiRttMs,
      avgExternalDeliveryMs: perf.latency.avgExternalDeliveryMs,
      avgEdgeToLocalMs: perf.latency.avgEdgeToLocalMs,
      recentTraces: perf.latency.recentTraces.slice(0, 6),
    },
  });
}
