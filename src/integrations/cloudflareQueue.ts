import { createDecipheriv, hkdfSync } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { emitDiagnosticsUpdate, getRealtimeHub } from '../realtime.ts';
import type { AppConfig } from '../types.ts';
import { processMetaWhatsAppWebhook } from './whatsappAdapter.ts';

type Lease = { body: string; lease_id: string; timestamp_ms: number };

function openEvent(body: string, secret: string) {
  // HTTP pull may base64-wrap text depending on the producer content type.
  const text = body.startsWith('v1.') ? body : Buffer.from(body, 'base64').toString('utf8');
  if (!text.startsWith('v1.')) throw Error('Unexpected queue version');
  const data = Buffer.from(text.slice(3), 'base64');
  if (data.length < 61 || data.length > 96_060) throw Error('Invalid event size');
  const key = hkdfSync('sha256', secret, 'nasalux-wa-3937', 'queue/v1', 32);
  const decrypt = createDecipheriv('aes-256-gcm', Buffer.from(key), data.subarray(0,12));
  decrypt.setAuthTag(data.subarray(-16));
  const clear = Buffer.concat([decrypt.update(data.subarray(12,-16)), decrypt.final()]);
  return { raw: clear.subarray(32), signature: 'sha256=' + clear.subarray(0,32).toString('hex') };
}

export function cloudflareInbox(db: DatabaseSync, config: AppConfig,
    settings: Record<string,string>, transport: typeof fetch = fetch) {
  const { CF_ACCOUNT_ID: account, CF_QUEUE_ID: queue, CF_QUEUE_TOKEN: token } = settings;
  if (![account,queue].every(id => /^[0-9a-f]{32}$/i.test(id)) || !token?.trim())
    throw Error('Check CF_ACCOUNT_ID, CF_QUEUE_ID and CF_QUEUE_TOKEN in data/staging/cloudflare.env');
  if (config.meta.phoneNumberId !== '1543368302191108' || !config.stagingRecipient || !config.meta.appSecret)
    throw Error('Cloudflare staging requires Nasalux 3937 and a test recipient.');
  const hub = getRealtimeHub(db);
  hub.queue.mode = 'cloudflare_queue';
  const base = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/queues/' + queue + '/messages/';
  async function api(action: 'pull' | 'ack', body: object) {
    const res = await transport(base + action, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw Error('Cloudflare ' + action + ' HTTP ' + res.status);
    const data = await res.json() as { success?: boolean; result?: { messages?: Lease[]; message_backlog_count?: number } };
    if (data.success !== true) throw Error('Cloudflare ' + action + ' failed');
    return data.result;
  }

  return async function drain() {
    let pulledThisDrain = 0;
    try {
      // On restart consume the backlog before letting the scheduler send reminders.
      for (let page=0; page<20; page++) {
        hub.queue.lastPollAt = new Date().toISOString();
        hub.queue.totalPullRequests += 1;
        const result = await api('pull', { batch_size: 25, visibility_timeout_ms: 120000 });
        const rows = result?.messages;
        if (!Array.isArray(rows)) throw Error('Invalid Cloudflare pull response');
        const backlogCount = typeof result?.message_backlog_count === 'number' ? result.message_backlog_count : 0;
        hub.queue.backlogCount = backlogCount;
        if (!rows.length) {
          hub.queue.emptyPullRequests += 1;
          hub.queue.consecutiveErrors = 0;
          hub.queue.lastError = null;
          hub.queue.health = 'healthy';
          hub.queue.lastSuccessSyncAt = new Date().toISOString();
          if (pulledThisDrain > 0) emitDiagnosticsUpdate(db);
          return !backlogCount;
        }
        pulledThisDrain += rows.length;
        hub.queue.messagesPulled += rows.length;
        hub.markActivity();
        const acks = [], retries = [];
        for (const row of rows.sort((a,b) => a.timestamp_ms - b.timestamp_ms)) {
          if (!row?.lease_id) throw Error('Missing Cloudflare lease');
          try {
            const {raw,signature} = openEvent(row.body,config.meta.appSecret);
            const headers: Record<string, string> = { 'x-hub-signature-256': signature };
            if (typeof row.timestamp_ms === 'number' && Number.isFinite(row.timestamp_ms)) {
              headers['x-nasalux-edge-ts'] = String(row.timestamp_ms);
            }
            const event = await processMetaWhatsAppWebhook(db, config, raw, headers);
            // A duplicate of an interrupted/failed delivery is not a successful delivery.
            const stored = db.prepare("SELECT 1 FROM webhook_events WHERE id=? AND signature_valid=1 AND status IN ('PROCESSED','IGNORED_STALE')").get(event.webhookEventId);
            if (!stored) throw Error('Local webhook incomplete');
            acks.push({lease_id:row.lease_id});
          } catch {
            retries.push({lease_id:row.lease_id, delay_seconds:60});
          }
        }
        await api('ack',{acks,retries});
        if (retries.length) throw Error('Queue event requires review');
        hub.queue.consecutiveErrors = 0;
        hub.queue.lastError = null;
        hub.queue.health = 'healthy';
        hub.queue.lastSuccessSyncAt = new Date().toISOString();
        // Skip extra empty pull round-trip when batch is partial and queue reports zero backlog.
        if (rows.length < 25 && backlogCount === 0) {
          emitDiagnosticsUpdate(db);
          return true;
        }
      }
      if (pulledThisDrain > 0) emitDiagnosticsUpdate(db);
      return false;
    } catch (err) {
      hub.queue.consecutiveErrors += 1;
      hub.queue.lastError = err instanceof Error ? err.message : String(err);
      hub.queue.health = 'degraded';
      emitDiagnosticsUpdate(db);
      throw err;
    }
  };
}
