// Private live entry point only. The shadow Worker never imports this file.
import {resolveOrderPhone,classify} from '../../src/integrations/shopifyDryRun.ts';
import {formatInr} from '../../src/utils.ts';
import {SENDER_ID} from './meta-probe.mjs';
const GAP=7200000;
const enabled=`EXISTS(SELECT 1 FROM nx_automation WHERE id=1 AND enabled=1 AND online_from<purchases.created)`;
const prompts=['order_confirmation_v1','order_confirmation_reminder_1','order_confirmation_final_v1'];
export const statement=(env,sql,...args)=>env.DB.prepare(sql).bind(...args);
export function live(env) {
  return env.MODE==='live' && env.NX_CUTOVER==='3937' && /^v\d+\.\d+$/.test(env.META_API_VERSION)
    && !!env.META_ACCESS_TOKEN && !!env.META_APP_SECRET && /^\+\d{8,15}$/.test(env.EXCLUDED_PHONE||'')
    && /^\+\d{6,11}3937$/.test(env.SENDER_PHONE||'');
}

function makePayload(p,kind,items){
  const base={messaging_product:'whatsapp',to:p.phone.slice(1)};
  if(kind==='help_ack_v1'){
    const body="Hi "+p.customer+", we've received your help request for order "+p.number+". Someone from the Nasalux team will contact you on WhatsApp.";
    return [{...base,type:'text',text:{body,preview_url:false}},body];
  }
  const summary=items.map(i=>i.title+' x'+i.qty).join(', ');
  const body=[p.customer,p.number,summary,formatInr(p.amount),'COD'].map(v=>String(v).replace(/\s+/g,' ').trim());
  const confirm=kind==='order_confirmed_v1';
  const components=[{type:'body',parameters:body.map(text=>({type:'text',text}))}];
  if(!confirm) ['confirm','help'].forEach((action,index)=>components.push({
    type:'button',sub_type:'quick_reply',index:String(index),
    parameters:[{type:'payload',payload:action+':'+p.id+':'+p.token}]
  }));
  return [{...base,type:'template',template:{name:confirm?'nasalux_cod_order_confirmed':'nasalux_cod_order_confirm',
    language:{code:'en'},components}},(confirm?'Confirmed · ':'Confirmation · ')+body.join(' · ')];
}

async function send(env,reader,p,now,transport) {
  const ack=p.state==='CONFIRMED'||p.state==='CUSTOMER_SUPPORT';
  const kind=ack?(p.state==='CONFIRMED'?'order_confirmed_v1':'help_ack_v1'):prompts[p.attempts];
  if(!kind)return;
  const stmt=(sql,...args)=>statement(env,sql,...args);
  const stop=async reason=>stmt(`UPDATE purchases SET due=NULL,reason=?,
    state=CASE WHEN state='AWAITING_CONFIRMATION' THEN 'NEEDS_ACTION' ELSE state END
    WHERE id=? AND epoch=? AND state=? AND attempts=?`,reason,p.id,p.epoch,p.state,p.attempts).run();
  if(p.phone===env.EXCLUDED_PHONE||!/^\+91[6-9]\d{9}$/.test(p.phone)||p.phone===env.SENDER_PHONE)
    return stop('Restricted phone');
  if(ack && (!p.replied || now-p.replied>=86400000))return stop('Reply window expired');
  const d=await reader.codDetails(p.gid);
  const o=d.order;
  if(o.id!==p.gid || o.name!==p.number || o.created!==p.created || o.updated<p.updated ||
    o.test || o.cancelled || !o.cod || o.financial!=='PENDING' || o.currency!=='INR' ||
    d.consent!=='Yes'||resolveOrderPhone(d.phones).phone!==p.phone|| !d.items.length ||
    +o.amount!==p.amount || JSON.stringify(d.items)!==p.items)
    return stop('Shopify details or consent changed');
  if(o.fulfillment==='ON_HOLD'&&!ack)return;
  if(classify(o)!=='Preview')return stop('Check fulfillment before contact');
  const key=p.id+':'+kind;
  const [payload,body]=makePayload(p,kind,d.items);
  // Reserve each send only once. Never resubmit on an ambiguous response.
  const claimed=await stmt(`INSERT OR IGNORE INTO chats(k,oid,kind,body,status,stamp,actor)
    SELECT ?,id,?,?,'SENDING',?,'cloud' FROM purchases
    WHERE id=? AND epoch=? AND attempts=? AND state=? AND consent=1 AND phone=? AND history=0
      AND created>epoch AND due<=? AND updated<=? AND token=?
      AND ${enabled}
      AND epoch=(SELECT since FROM control WHERE id=1 AND issue='' AND page IS NULL AND last_sync>=?)
      AND NOT EXISTS(SELECT 1 FROM optouts WHERE phone=purchases.phone)`,
    key,kind,body,now,p.id,p.epoch,p.attempts,p.state,p.phone,now,o.updated,p.token,now-180000).run();
  if(!claimed.meta.changes){
    const prior=await stmt('SELECT status,stamp FROM chats WHERE k=?',key).first();
    if(prior?.status==='SENDING'&&now-prior.stamp>120000)await stop('Uncertain send. Check Meta before retry.');
    return;
  }
  let event=null,status='UNKNOWN';
  try {
    const response=await transport('https://graph.facebook.com/'+env.META_API_VERSION+'/'+SENDER_ID+'/messages',{
      method:'POST',redirect:'manual',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+env.META_ACCESS_TOKEN,'Content-Type':'application/json'},
      body:JSON.stringify(payload)
    });
    const id=(await response.json().catch(()=>null))?.messages?.[0]?.id;
    if(response.ok && typeof id==='string' && id.length){event=id;status='SENT';}
    else if(response.status>=400&&response.status<500&&response.status!==408)status='FAILED';
  }catch{ /* No automatic retry after a request leaves the Worker. */ }
  const accepted=!!event, attempt=p.attempts+Number(!ack&&accepted);
  const due=!ack&&accepted&&attempt<3?now+GAP:null;
  const reason=accepted?(attempt===3&&!ack?'No response after two reminders':''):'Review '+status.toLowerCase()+' delivery';
  await env.DB.batch([
    stmt('UPDATE chats SET status=?,event=? WHERE k=?',status,event,key),
    stmt(`UPDATE purchases SET attempts=?,due=?,reason=?,state=CASE WHEN ? THEN 'NEEDS_ACTION' ELSE state END
      WHERE id=? AND state=? AND attempts=? AND epoch=?`,attempt,due,reason,Number(!ack&&(!accepted||attempt===3)),p.id,p.state,p.attempts,p.epoch)
  ]);
}

export async function processDue(env,reader,now=Date.now(),transport=(url,init)=>globalThis.fetch(url,init)) {
  if(!live(env))return;
  const stmt=(sql,...args)=>statement(env,sql,...args);
  const c=await stmt('SELECT c.* FROM control c JOIN nx_automation a ON c.id=a.id WHERE c.id=? AND a.enabled=1',1).first();
  if(!c?.since||c.since>now||c.issue||c.page||!c.last_sync||c.last_sync<c.since||now-c.last_sync>180000)return;
  await stmt(`UPDATE purchases SET epoch=?,due=?,state='AWAITING_CONFIRMATION',reason=''
    WHERE epoch=0 AND history=0 AND created>? AND created<=? AND state='AUTOMATION_OFF'
    AND ${enabled}
    AND consent=1 AND attempts=0 AND number NOT IN ('#1301','#1304') AND phone NOT IN (?,?)
    AND NOT EXISTS(SELECT 1 FROM optouts WHERE phone=purchases.phone)
    AND EXISTS(SELECT 1 FROM control WHERE id=1 AND since=?)`,c.since,now,c.since,now,env.SENDER_PHONE,env.EXCLUDED_PHONE,c.since).run();
  const {results}=await stmt(`SELECT * FROM purchases WHERE epoch=? AND due<=? AND
    ${enabled} AND state IN ('AWAITING_CONFIRMATION','CONFIRMED','CUSTOMER_SUPPORT')
    ORDER BY due,id LIMIT 2`,c.since,now).all();
  for(const p of results)await send(env,reader,p,now,transport);
}
