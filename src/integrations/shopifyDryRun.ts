import type { DatabaseSync } from 'node:sqlite';
import type { Summary } from './shopifyClient.ts';
import { normalizePhone } from '../utils.ts';

export function resolveOrderPhone(phones:(string|null|undefined)[]) {
  const present=phones.filter((p):p is string=>p!=null && p.trim()!=='');
  if(!present.length) return {reason:'Phone missing',phone:''};
  if(present.some(p=>!/^(?:\+?91|0)?[6-9]\d{9}$/.test(p.replace(/[ ()-]/g,''))))
    return {reason:'Check phone format',phone:''};
  const normalized=present.map(normalizePhone);
  if(new Set(normalized).size!==1) return {reason:'Phone mismatch',phone:''};
  return {reason:phones[0]?.trim()?'Order phone':phones[1]?.trim()?'Shipping phone':'Billing phone',phone:normalized[0]};
}

// No messaging or write-capable Shopify adapter belongs in this module.
export function initDryRun(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shopify_preview_start(
      store TEXT PRIMARY KEY, started INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shopify_preview(
      id TEXT PRIMARY KEY, reason TEXT NOT NULL, previewed INTEGER);
    CREATE TABLE IF NOT EXISTS shopify_contact_check(
      id TEXT PRIMARY KEY, version INTEGER NOT NULL, result TEXT NOT NULL, retry_at INTEGER, consent TEXT);
  `);
  if(!db.prepare('PRAGMA table_info(shopify_contact_check)').all().some(r=>r.name==='consent')){
    db.exec('ALTER TABLE shopify_contact_check ADD COLUMN consent TEXT');
  }
}

export function classify(order:Summary) {
  if(order.test) return 'Test';
  if(order.cancelled) return 'Cancelled';
  if(!order.cod) return order.financial==='PAID'?'Prepaid':'Non-COD';
  if(order.financial!=='PENDING') return 'Payment changed';
  if(order.fulfillment!=='UNFULFILLED') return 'Fulfillment changed';
  if(order.currency!=='INR' || !(Number(order.amount)>0)) return 'Check amount';
  return 'Preview';
}

// Run in the final sync transaction. Recheck current summaries, including rows
// committed by a previous interrupted page. Never restart a reminder clock on replay.
export function updateDryRun(db:DatabaseSync,store:string,now:number) {
  db.prepare('INSERT OR IGNORE INTO shopify_preview_start VALUES(?,?)').run(store,now);
  const start=Number(db.prepare('SELECT started FROM shopify_preview_start WHERE store=?').get(store)!.started);
  db.exec('DELETE FROM shopify_preview WHERE NOT EXISTS (SELECT 1 FROM shopify_summary s WHERE s.id=shopify_preview.id)');
  const save=db.prepare(`INSERT INTO shopify_preview(id,reason,previewed) VALUES(?,?,?)
    ON CONFLICT(id) DO UPDATE SET reason=excluded.reason,
      previewed=COALESCE(shopify_preview.previewed,excluded.previewed)
    WHERE shopify_preview.reason<>excluded.reason`);
  const candidates=db.prepare(`SELECT summary FROM shopify_summary
    WHERE json_extract(summary,'$.created')>? AND json_extract(summary,'$.created')<=?`);
  for(const row of candidates.all(start,now)) {
    const order=JSON.parse(String(row.summary)) as Summary;
    const reason=classify(order);
    save.run(order.id,reason,reason==='Preview'?now:null);
  }
  db.exec(`DELETE FROM shopify_contact_check WHERE NOT EXISTS (
    SELECT 1 FROM shopify_preview JOIN shopify_summary USING(id)
    WHERE shopify_preview.id=shopify_contact_check.id AND reason='Preview' AND updated=version)`);
  return start;
}

export function previewPlan(reason:string,first:number|null,now:number) {
  if(reason!=='Preview'||first===null) return {reason,times:[],stage:0};
  const times=[first,first+2*3600000,first+4*3600000];
  return {reason,times,stage:times.filter(time=>time<=now).length};
}
