import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WebhookProvider, WebhookStatus } from '../types.ts';
import { generateId } from '../utils.ts';

export function verifyTimingSafeBuffer(expected: Buffer, actual: Buffer): boolean {
  if (expected.length === 0 || expected.length !== actual.length) {
    return false;
  }
  return crypto.timingSafeEqual(expected, actual);
}

export function persistWebhookReceived(
  db: DatabaseSync,
  params: {
    provider: WebhookProvider;
    eventId: string;
    topic: string;
    payloadJson: string;
    signatureValid: boolean;
    occurredAt: string | null;
    receivedAt: string;
  },
): { duplicate: boolean; rowId: string } {
  const existing = db
    .prepare('SELECT id FROM webhook_events WHERE provider = ? AND event_id = ?')
    .get(params.provider, params.eventId) as { id?: string } | undefined;

  if (existing?.id) {
    return { duplicate: true, rowId: existing.id };
  }

  const rowId = generateId('whk');
  const result = db
    .prepare(
      `INSERT INTO webhook_events (
        id, provider, event_id, topic, payload_json, signature_valid,
        status, occurred_at, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'RECEIVED', ?, ?)
      ON CONFLICT(provider, event_id) DO NOTHING`,
    )
    .run(
      rowId,
      params.provider,
      params.eventId,
      params.topic,
      params.payloadJson,
      params.signatureValid ? 1 : 0,
      params.occurredAt,
      params.receivedAt,
    );

  if (result.changes === 0) {
    const raced = db
      .prepare('SELECT id FROM webhook_events WHERE provider = ? AND event_id = ?')
      .get(params.provider, params.eventId) as { id?: string } | undefined;
    return { duplicate: true, rowId: raced?.id ?? rowId };
  }

  return { duplicate: false, rowId };
}

export function updateWebhookStatus(
  db: DatabaseSync,
  rowId: string,
  status: WebhookStatus,
  processedAt: string,
  errorText: string | null = null,
): void {
  db.prepare(
    `UPDATE webhook_events
     SET status = ?,
         processed_at = ?,
         error_text = ?
     WHERE id = ?`,
  ).run(status, processedAt, errorText, rowId);
}
