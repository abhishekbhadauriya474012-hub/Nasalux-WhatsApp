import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';

function literal(value) {
  if (value == null) return 'NULL';
  if (typeof value==='number' && Number.isFinite(value)) return String(value);
  if (typeof value!=='string') throw Error('Unexpected data type');
  // Keep SQL, quotes, emoji and line breaks in message bodies unambiguous.
  return "CAST(X'"+Buffer.from(value).toString('hex')+"' AS TEXT)";
}

export function snapshot(path=fileURLToPath(new URL('../../data/staging/nasalux-3937/orders.db',import.meta.url))) {
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    db.exec('BEGIN');
    const from=JSON.parse(db.prepare("SELECT value_json FROM app_settings WHERE key='shopify_visibility_cutoff'").get().value_json).cutoff;
    if (!Number.isSafeInteger(from)||from<1||from>Date.now()) throw Error('Invalid cutoff');
    const sql=[], rows=db.prepare(`SELECT o.*,w.inbound_at FROM orders o
      LEFT JOIN whatsapp_reply_windows w ON w.order_id=o.id AND w.customer_phone=o.phone
      WHERE o.shopify_order_id IS NOT NULL AND o.order_number<>'#1301' ORDER BY o.created_at`).all();
    let orders=0,messages=0;
    for(const row of rows) {
      const created=Date.parse(row.created_at);
      if (!/^gid:\/\/shopify\/Order\/\d+$/.test(row.shopify_order_id)||!Number.isFinite(created)||created<from) continue;
      const values=[row.shopify_order_id,row.id,row.order_number,row.customer_name,row.phone,row.action_token,
        created,Date.parse(row.shopify_updated_at)||created,row.items_json,row.amount_inr,
        row.whatsapp_opt_in,row.skip_reason||'',row.visibility_state||'NEEDS_ACTION',
        row.attempts_count,row.inbound_at||0,1];
      sql.push(`INSERT INTO purchases(gid,id,number,customer,phone,token,created,updated,items,amount,consent,reason,state,attempts,replied,history)
        SELECT ${values.map(literal).join(',')} WHERE (SELECT since FROM control WHERE id=1)=0
        ON CONFLICT(gid) DO UPDATE SET id=excluded.id,token=excluded.token,attempts=excluded.attempts,
        replied=excluded.replied,history=1,state=excluded.state,reason=excluded.reason,
        phone=excluded.phone,customer=excluded.customer,items=excluded.items,consent=excluded.consent,
        amount=excluded.amount,updated=excluded.updated
        WHERE purchases.epoch=0 AND purchases.updated<=excluded.updated;`);
      orders++;
      for(const m of db.prepare('SELECT * FROM messages WHERE order_id=? ORDER BY rowid').all(row.id)) {
        const vals=['history:'+m.id,row.id,m.external_message_id||null,
          m.direction==='INBOUND'?'in':m.template_name||'out',m.body||'',
          m.delivery_status==='QUEUED'?'HISTORY_ONLY':m.delivery_status,Date.parse(m.created_at),'local'];
        sql.push(`INSERT INTO chats(k,oid,event,kind,body,status,stamp,actor)
          SELECT ${vals.map(literal).join(',')} WHERE (SELECT since FROM control WHERE id=1)=0
          AND EXISTS(SELECT 1 FROM purchases WHERE id=${literal(row.id)} AND epoch=0)
          ON CONFLICT(k) DO UPDATE SET status=excluded.status,event=excluded.event;`);
        messages++;
      }
    }
    for (const {phone} of db.prepare("SELECT phone FROM cod_opt_out UNION SELECT phone FROM orders WHERE confirmation_status='OPTED_OUT'").all()) {
      if (phone) sql.push('INSERT OR IGNORE INTO optouts(phone) SELECT '+literal(phone)+' WHERE (SELECT since FROM control WHERE id=1)=0;');
    }
    if (sql.some(s=>s.length>95000)) throw Error('Oversized snapshot row');
    return {from,orders,messages,sql:sql.join('\n')};
  } finally {db.close();}
}
