import {live,statement} from './confirmation.mjs';
import {SENDER_ID} from './meta-probe.mjs';
const enc=new TextEncoder();

// Matches deploy/whatsapp-edge/worker.mjs v1. Verify the original Meta signature as well.
export async function unseal(text,secret){
  if(typeof text!=='string'||!text.startsWith('v1.')||text.length>130000||!secret)throw Error('Envelope');
  const bytes=Uint8Array.from(atob(text.slice(3)),c=>c.charCodeAt(0));
  if(bytes.length<61||bytes.length>96060)throw Error('Size');
  const root=await crypto.subtle.importKey('raw',enc.encode(secret),'HKDF',false,['deriveKey']);
  const key=await crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt:enc.encode('nasalux-wa-3937'),
    info:enc.encode('queue/v1')},root,{name:'AES-GCM',length:256},false,['decrypt']);
  const data=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(0,12)},key,bytes.slice(12)));
  const hmac=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);
  if(!await crypto.subtle.verify('HMAC',hmac,data.slice(0,32),data.slice(32)))throw Error('Signature');
  const obj=JSON.parse(new TextDecoder().decode(data.slice(32)));
  if(obj?.object!=='whatsapp_business_account'||!Array.isArray(obj.entry))throw Error('Invalid payload');
  return obj;
}

async function incoming(env,m,now){
  const q=(sql,...args)=>statement(env,sql,...args);
  if(!m?.id||typeof m.id!=='string'||!/^\d{8,15}$/.test(m.from))return;
  const phone='+'+m.from, stamp=Number(m.timestamp)*1000;
  if(!Number.isSafeInteger(stamp)||stamp<=0||stamp>now+300000)return;
  const text=m.type==='text' ? String(m.text?.body||'').trim().slice(0,4096):'';
  const payload=m.type==='button'?m.button?.payload:m.type==='interactive'?m.interactive?.button_reply?.id:null;
  const tap=/^(confirm|help):([\w-]+):([\w-]+)$/.exec(payload||'');
  if(!text&&!tap)return;
  const stop=/\b(stop|unsubscribe|opt[\s-]?out|band karo|mat bhejo)\b/i.test(text);
  if(stop)await env.DB.batch([
    q('INSERT OR IGNORE INTO optouts(phone) VALUES(?)',phone),
    q("UPDATE purchases SET state='OPTED_OUT',reason='Opted out',due=NULL,consent=0 WHERE phone=?",phone)
  ]);
  const {results}=await q(`SELECT p.* FROM purchases p WHERE phone=?
    AND (? IS NULL OR (id=? AND token=?))
    AND EXISTS(SELECT 1 FROM chats h WHERE h.oid=p.id AND h.kind='order_confirmation_v1'
      AND h.event IS NOT NULL AND h.stamp<=? AND h.status IN ('SENT','DELIVERED','READ'))
    ORDER BY created DESC LIMIT 2`,phone,tap?.[2]??null,tap?.[2]??null,tap?.[3]??null,stamp+3000).all();
  if(!results.length)return;
  let p=results[0];
  if(!tap&&results.length>1){
    const match=m.context?.id && await q('SELECT oid FROM chats WHERE event=?',m.context.id).first();
    const chosen=results.find(r=>r.id===match?.oid);
    if(!chosen){
      // Keep unassigned replies visible for manual review, never confirm an arbitrary order.
      await env.DB.batch([q(`INSERT OR IGNORE INTO chats(k,oid,event,kind,body,status,stamp,actor)
        VALUES(?,'unassigned',?,'in',?,'RECEIVED',?,?)`,'in:'+m.id,m.id,text,stamp,phone),
        q(`UPDATE purchases SET state='CUSTOMER_SUPPORT',due=NULL,reason='Unassigned inbound reply'
          WHERE phone=? AND state='AWAITING_CONFIRMATION'`,phone)]);
      return;
    }
    p=chosen;
  }
  const kind=tap?.[1], confirm=kind==='confirm';
  const body=text||(confirm?'Confirm order':'Need help');
  const action=confirm?'CONFIRMED':'CUSTOMER_SUPPORT';
  const ack=!!tap && stamp>=now-86400000;
  const canAct=!stop&&p.consent===1&&['NEEDS_ACTION','AWAITING_CONFIRMATION'].includes(p.state)&&
    (p.state!=='NEEDS_ACTION'||p.reason==='No response after two reminders');
  const writes=[];
  if(canAct)writes.push(q(`UPDATE purchases SET state=?,reason='',replied=max(replied,?),
    due=CASE WHEN ? AND history=0 AND epoch>0 AND epoch=(SELECT since FROM control WHERE id=1) THEN ? ELSE NULL END
    WHERE id=? AND phone=? AND token=? AND state=? AND consent=1 AND replied<=?
    AND NOT EXISTS(SELECT 1 FROM optouts WHERE phone=?)
    AND NOT EXISTS(SELECT 1 FROM chats WHERE event=?)`,
    action,stamp,Number(ack),now,p.id,phone,p.token,p.state,stamp,phone,m.id));
  writes.push(q(`INSERT OR IGNORE INTO chats(k,oid,event,kind,body,status,stamp,actor)
      VALUES(?,?,?,'in',?,'RECEIVED',?,'customer')`,'in:'+m.id,p.id,m.id,body,stamp));
  writes.push(q('UPDATE purchases SET replied=max(replied,?) WHERE id=? AND phone=?',stamp,p.id,phone));
  await env.DB.batch(writes);
}

async function delivery(env,s) {
  const next=String(s.status).toUpperCase();
  if(!['SENT','DELIVERED','READ','FAILED'].includes(next)||!s.id||!/^\d{8,15}$/.test(s.recipient_id))return;
  const q=(sql,...args)=>statement(env,sql,...args);
  const phone='+'+s.recipient_id;
  const writes=[q(`UPDATE chats SET status=? WHERE event=? AND kind<>'in' AND
    oid IN (SELECT id FROM purchases WHERE phone=?) AND
    (status='SENT' OR (status='DELIVERED' AND ?='READ'))`,next,s.id,phone,next)];
  if(next==='FAILED')writes.push(q(`UPDATE purchases SET due=NULL,reason='Meta delivery failed',
    state=CASE WHEN state='AWAITING_CONFIRMATION' THEN 'NEEDS_ACTION' ELSE state END
    WHERE phone=? AND id=(SELECT oid FROM chats WHERE event=? AND status='FAILED')
    AND state NOT IN ('CANCELLED','OPTED_OUT','PREPAID')`,phone,s.id));
  await env.DB.batch(writes);
}

export async function consume(env,body,now=Date.now()){
  if(!live(env))throw Error('Consumer not armed');
  const c=await statement(env,'SELECT since FROM control WHERE id=?',1).first();
  if(!c?.since)throw Error('Consumer not activated');
  const event=await unseal(body,env.META_APP_SECRET);
  for(const e of event.entry)for(const change of e.changes||[]){
    const value=change.value;
    if(change.field!=='messages'||value?.metadata?.phone_number_id!==SENDER_ID)continue;
    for(const m of value.messages||[])await incoming(env,m,now);
    for(const s of value.statuses||[])await delivery(env,s);
  }
  await statement(env,'UPDATE control SET last_inbound=? WHERE id=1',now).run();
}
