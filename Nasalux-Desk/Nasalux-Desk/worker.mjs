const DAY=86400000, life=43200, enc=new TextEncoder();
const json=(obj,status=200,headers={})=>Response.json(obj,{status,headers});
const error=(msg,status=400)=>json({error:msg},status);
const cookie=(v,seconds)=>({'Set-Cookie':'__Host-nxdesk='+v+'; Path=/; Max-Age='+seconds+'; Secure; HttpOnly; SameSite=Strict'});
export async function digest(s) {
  const bytes=await crypto.subtle.digest('SHA-256',enc.encode(s));
  return Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
}
const credential=(env,role)=>role==='owner'?env.OWNER_HASH:role==='partner'?env.PARTNER_HASH:null;
const hex=bytes=>Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
const valid=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const unhex=s=>Uint8Array.from(s.match(/../g),b=>parseInt(b,16));
async function passwordRow(q,role,secret){
  if(!valid(secret))return null;
  return q('SELECT revision,salt,verifier FROM nx_panel_passwords WHERE staff=? AND generation=?',role,await digest(secret)).first();
}
// The browser stretches the password. A second, keyed verifier keeps a D1 dump alone insufficient.
async function mac(secret,role,salt,proof,check){
  const key=await crypto.subtle.importKey('raw',unhex(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
  const input=enc.encode(['nxdesk-v1',role,salt,proof].join('|'));
  return check===undefined?hex(await crypto.subtle.sign('HMAC',key,input)):
    valid(check)&&crypto.subtle.verify('HMAC',key,unhex(check),input);
}
async function access(req,env,q,path,data,now){
  const {role,key,proof,salt}=data,secret=credential(env,role);
  const denied=()=>error('Check your account and password or setup key.',401);
  if(!valid(secret))return denied();
  if(!(await env.LOGIN_LIMIT.limit({key:req.headers.get('CF-Connecting-IP')||'local'})).success)
    return error('Too many attempts. Try again in a minute.',429);
  const old=await passwordRow(q,role,secret);
  const setup=path==='/api/setup',change=path==='/api/change';
  if(setup||path==='/api/key-check'){
    if(old||typeof key!=='string'||!/^[-_a-zA-Z0-9]{32}$/.test(key)||await digest(key)!==secret)return denied();
    if(!setup)return json({role,ready:!!(await q('SELECT id FROM control WHERE id=1').first())});
  }
  if(!valid(proof))return denied();
  if(!setup){
    if(!old||!await mac(secret,role,old.salt,proof,old.verifier))return denied();
    if(change&&(await auth(req,env,q,now))?.staff!==role)return error('Sign in again to change your password.',403);
  }
  const gen=await digest(secret);
  let revision=old?.revision;
  if(change||setup){
    const next=change?data.next:proof;
    if(!valid(salt)||!valid(next)||salt===old?.salt)return error('Please enter a new password.');
    revision=crypto.randomUUID();
    const verifier=await mac(secret,role,salt,next);
    // Accept a setup key once per rotation. A stale form cannot replace another session's change.
    const result=change?await q('UPDATE nx_panel_passwords SET salt=?,verifier=?,revision=? WHERE staff=? AND generation=? AND revision=?',
      salt,verifier,revision,role,gen,old.revision).run():
      await q('INSERT INTO nx_panel_passwords(staff,generation,salt,verifier,revision) VALUES(?,?,?,?,?) ON CONFLICT(staff) DO UPDATE SET generation=excluded.generation,salt=excluded.salt,verifier=excluded.verifier,revision=excluded.revision WHERE nx_panel_passwords.generation<>excluded.generation',
       role,gen,salt,verifier,revision).run();
    if(!result.meta.changes)return error('Account changed. Refresh and sign in.',409);
  }
  const token=crypto.randomUUID()+crypto.randomUUID();
  await env.DB.batch([q('DELETE FROM nx_panel_sessions WHERE expires<=? OR (staff=? AND generation<>?)',now,role,revision),
    q('INSERT INTO nx_panel_sessions VALUES(?,?,?,?)',await digest(token),role,revision,now+life*1000)]);
  return json({role},200,cookie(token,life));
}
async function auth(req,env,q,now){
  const value=req.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-nxdesk=([a-f0-9-]{72})(?:;|$)/)?.[1];
  if(!value)return;
  const s=await q('SELECT s.sid,s.staff,p.generation FROM nx_panel_sessions s JOIN nx_panel_passwords p ON p.staff=s.staff AND p.revision=s.generation WHERE s.sid=? AND s.expires>?',await digest(value),now).first();
  const key=s&&credential(env,s.staff);
  if(valid(key)&&s.generation===await digest(key))return s;
}
const base=' FROM nx_desk_orders p LEFT JOIN nx_panel_cases r ON r.oid=p.id ';
const bucket=`CASE
 WHEN p.state IN ('CUSTOMER_SUPPORT','NEEDS_HELP','NEEDS_ACTION','ON_HOLD','NO_RESPONSE') AND r.handled>0 AND r.last_in=p.replied THEN 'resolved'
 WHEN p.state IN ('CUSTOMER_SUPPORT','NEEDS_HELP') THEN 'help'
 WHEN p.state IN ('NEEDS_ACTION','ON_HOLD','NO_RESPONSE') THEN 'review'
 WHEN p.state IN ('CONFIRMED','CUSTOMER_CONFIRMED') THEN 'confirmed'
 WHEN p.state IN ('AWAITING_CONFIRMATION','PENDING_CONFIRMATION') THEN 'waiting'
 ELSE 'other' END`;
const columns='p.id,p.number,p.customer,p.created,p.amount,p.currency,p.readonly,p.state,p.reason,p.attempts,p.due,p.replied,p.consent,'+bucket+' AS bucket';
const last='(SELECT MAX(h.stamp) FROM chats h WHERE h.oid=p.id)';
const verified="EXISTS(SELECT 1 FROM chats h WHERE h.oid=p.id AND h.kind='in' AND h.status='RECEIVED' AND h.event IS NOT NULL AND h.stamp=p.replied)";
function clean(p){
  if(p.state==='AUTOMATION_OFF')p.reason='Not enrolled for automatic sending';
  return p;
}
async function list(db,q,params,role,now){
  const view=params.get('view')||'orders',filter=params.get('filter')||'all';
  const days=Number(params.get('days')),offset=Math.max(0,Number(params.get('offset'))|0);
  const search=(params.get('q')||'').trim().slice(0,80).toLowerCase();
  const day=Math.floor((now+19800000)/DAY)*DAY-19800000;
  const floor=[1,7,30].includes(days)?day-(days===1?0:days)*DAY:0;
  const clauses=['p.created>=?'],args=[floor];
  if(search){
    clauses.push('(instr(lower(p.customer),?) OR instr(lower(p.number),?) OR instr(p.phone,?))');
    args.push(search,search,search);
  }
  if(view==='inbox')clauses.push('EXISTS(SELECT 1 FROM chats h WHERE h.oid=p.id)');
  if(view==='action')clauses.push("("+bucket+") IN ('help','review')");
  if(filter!=='all'){clauses.push('('+bucket+')=?');args.push(filter);}
  const sort=view==='orders'?'p.created':'MAX(p.created,COALESCE('+last+',0))';
  const limit=params.get('quick')==='1'?1000:20;
  const rowsQuery=q(`SELECT ${columns},substr(p.phone,-4) AS tail,${last} AS activity,
    (SELECT substr(h.body,1,95) FROM chats h WHERE h.oid=p.id ORDER BY h.stamp DESC,h.rowid DESC LIMIT 1) AS preview,
    (SELECT h.status FROM chats h WHERE h.oid=p.id AND h.kind<>'in' ORDER BY h.stamp DESC,h.rowid DESC LIMIT 1) AS delivery
    ${base} WHERE ${clauses.join(' AND ')} ORDER BY ${sort} DESC,p.id LIMIT ? OFFSET ?`,...args,limit+1,offset);
  const [page,stats,series,status]=await db.batch([
    rowsQuery,
    q('SELECT '+bucket+' AS bucket,count(*) AS n'+base+'WHERE p.created>=? GROUP BY bucket',floor),
    q('SELECT CAST((created-?)/86400000 AS INTEGER) AS day,count(*) AS n FROM nx_desk_orders WHERE created>=? AND created<=? GROUP BY day',day-6*DAY,day-6*DAY,now),
    q(`SELECT c.since,c.last_sync,c.issue<>'' AS problem,c.page IS NOT NULL AS busy,
      a.enabled,a.revision,a.seen,h.synced AS history_sync,h.cursor IS NOT NULL AS importing,h.issue<>'' AS history_error,
      (SELECT count(*) FROM chats WHERE oid='unassigned') AS unmatched FROM control c
      JOIN nx_automation a ON a.id=c.id JOIN nx_history_progress h ON h.id=c.id WHERE c.id=1`)
  ]);
  return json({role,health:status.results[0],now,counts:stats.results,trend:series.results,
    more:page.results.length>limit,rows:page.results.slice(0,limit).map(clean)});
}
async function automation(db,q,staff,data,now){
  if(staff!=='owner')return error('Only the owner can change automation.',403);
  if(typeof data.enabled!=='boolean'||!Number.isSafeInteger(data.revision))return error('Invalid switch request.');
  const on=Number(data.enabled);
  // Compare-and-set. Taking the desk offline retires outstanding timers, not conversations.
  const [result]=await db.batch([
    q(`UPDATE nx_automation SET enabled=?,online_from=CASE WHEN ? THEN ? ELSE online_from END,
      changed=?,revision=revision+1 WHERE id=1 AND revision=? AND enabled<>? AND seen>0
      AND (?=0 OR (seen>=? AND EXISTS(SELECT 1 FROM control WHERE id=1 AND since>0 AND issue='' AND last_sync>=?)))`,
      on,on,now,now,data.revision,on,on,now-180000,now-180000),
    q(`UPDATE purchases SET due=NULL,
      state=CASE WHEN state='AWAITING_CONFIRMATION' THEN 'NEEDS_ACTION' ELSE state END,
      reason='Automation paused by owner'
      WHERE due IS NOT NULL AND epoch>0 AND history=0 AND ?=0
      AND EXISTS(SELECT 1 FROM nx_automation WHERE id=1 AND enabled=0 AND revision=? AND changed=?)`,on,data.revision+1,now)
  ]);
  if(!result.meta.changes)return error('Status or sync changed. Refresh before retrying.',409);
  return json({enabled:on,revision:data.revision+1});
}
function lock(p,env,now){
  if(p.readonly)return 'Shopify history is read-only. No messages scheduled.';
  if(!env.META_ACCESS_TOKEN||!/^v\d+\.\d+$/.test(env.META_API_VERSION)||!env.EXCLUDED_PHONE||!env.SENDER_PHONE)return 'Reply service unavailable.';
  if(!p.consent||p.blocked||p.state==='OPTED_OUT')return 'WhatsApp consent missing or withdrawn.';
  if(!/^\+91[6-9]\d{9}$/.test(p.phone)||p.phone===env.SENDER_PHONE||p.phone===env.EXCLUDED_PHONE||['CANCELLED','PREPAID'].includes(p.state))
    return 'Replies unavailable for this order.';
  if(!p.verified||!p.replied||p.replied>now)return 'Waiting for the customer to message you.';
  if(now-p.replied>=DAY)return '24h window closed. Wait for a new customer message.';
  return '';
}
async function reply(q,p,data,env,now,staff,transport){
  const msg=typeof data.text==='string'?data.text.trim():'';
  if(!msg||msg.length>4096||!/^[-a-f0-9]{36}$/.test(data.requestId||''))return error('Check your message.');
  const reason=lock(p,env,now);
  if(reason)return error(reason,409);
  if(data.replied!==p.replied)return error('New message received. Refresh first.',409);
  const k='desk:'+data.requestId;
  // No recipient, status or sender ID supplied by the client can change this reservation.
  const result=await q(`INSERT OR IGNORE INTO chats(k,oid,kind,body,status,stamp,actor)
    SELECT ?,p.id,'owner_manual_reply',?,'SENDING',?,? FROM purchases p
    WHERE p.id=? AND p.phone=? AND p.replied=? AND p.state=? AND p.consent=1 AND ${verified}
    AND NOT EXISTS(SELECT 1 FROM optouts WHERE phone=p.phone)
    AND NOT EXISTS(SELECT 1 FROM chats h WHERE h.oid=p.id AND h.kind='owner_manual_reply'
      AND (h.status='SENDING' OR (h.body=? AND (h.status='UNKNOWN' OR (h.stamp>? AND h.status<>'FAILED')))))`,
    k,msg,now,staff,p.id,p.phone,p.replied,p.state,msg,now-30000).run();
  if(!result.meta.changes)return error('Already submitted or order changed. Check chat.',409);
  let event=null,status='UNKNOWN';
  try{
    const res=await transport('https://graph.facebook.com/'+env.META_API_VERSION+'/1543368302191108/messages',{
      method:'POST',redirect:'manual',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+env.META_ACCESS_TOKEN,'Content-Type':'application/json'},
      body:JSON.stringify({messaging_product:'whatsapp',to:p.phone.slice(1),type:'text',text:{body:msg,preview_url:false}})
    });
    const id=(await res.json().catch(()=>null))?.messages?.[0]?.id;
    if(res.ok&&typeof id==='string'&&id){status='SENT';event=id;}
    else if(res.status>=400&&res.status<500&&res.status!==408)status='FAILED';
  }catch{/* Do not retry an ambiguous send. */}
  await q('UPDATE chats SET status=?,event=? WHERE k=?',status,event,k).run();
  return status==='SENT'?json({status}):error(status==='FAILED'?'Meta rejected this message.':'Delivery unknown. Check before resending.',502);
}
async function route(req,env,now,transport){
  const url=new URL(req.url),path=url.pathname,post=req.method==='POST';
  if(!path.startsWith('/api/')){
    if(!['GET','HEAD'].includes(req.method))return error('Method not allowed',405);
    return env.ASSETS.fetch(req);
  }
  if(url.protocol!=='https:'||(!post&&req.method!=='GET')||req.headers.get('X-Nasalux')!=='desk'||
    (post&&(req.headers.get('Origin')!==url.origin||req.headers.get('Content-Type')!=='application/json')))
    return error('Invalid request.',403);
  const q=(sql,...args)=>args.length?env.DB.prepare(sql).bind(...args):env.DB.prepare(sql);
  let data={};
  if(post){
    if(Number(req.headers.get('Content-Length'))>26000)return error('Too large',413);
    try{data=await req.json();}catch{return error('Invalid body');}
    if(!data||typeof data!=='object')return error('Invalid body');
    if(['/api/login','/api/setup','/api/change','/api/key-check'].includes(path))return access(req,env,q,path,data,now);
  }
  if(!post&&path==='/api/access'){
    const role=url.searchParams.get('role');
    const row=await passwordRow(q,role,credential(env,role));
    return json({salt:row?.salt||null,version:1});
  }
  const s=await auth(req,env,q,now);
  if(!s)return error('Sign in to continue.',401);
  if(post&&path==='/api/logout'){
    await q('DELETE FROM nx_panel_sessions WHERE sid=?',s.sid).run();
    return json({},200,cookie('',0));
  }
  const params=url.searchParams;
  if(!post&&path==='/api/orders')return list(env.DB,q,params,s.staff,now);
  if(post&&path==='/api/automation')return automation(env.DB,q,s.staff,data,now);
  if(!post&&path==='/api/unassigned'){
    const offset=Math.max(0,Number(params.get('offset'))|0);
    const rows=(await q("SELECT actor,body,stamp FROM chats WHERE oid='unassigned' ORDER BY stamp DESC,rowid DESC LIMIT 41 OFFSET ?",offset).all()).results;
    return json({rows:rows.slice(0,40),more:rows.length>40});
  }
  const id=post?data.id:params.get('id');
  if(typeof id!=='string'||!/^[-\w]{1,100}$/.test(id))return error('Invalid order');
  const purchase=q(`SELECT ${columns},p.items,p.phone,r.staff AS handledBy,${verified} AS verified,
    EXISTS(SELECT 1 FROM optouts WHERE phone=p.phone) AS blocked ${base} WHERE p.id=?`,id);
  if(!post&&path==='/api/order'){
    const before=Number(params.get('before'))||Number.MAX_SAFE_INTEGER,cursor=Number(params.get('cursor'))||Number.MAX_SAFE_INTEGER;
    const [detail,chat]=await env.DB.batch([purchase,q(`SELECT rowid AS seq,kind,body,status,stamp,actor FROM chats
      WHERE oid=? AND (stamp<? OR (stamp=? AND rowid<?)) ORDER BY stamp DESC,rowid DESC LIMIT 61`,id,before,before,cursor)]);
    const p=detail.results[0],rows=chat.results;
    if(!p)return error('Order not found.',404);
    return json({order:{...clean(p),items:JSON.parse(p.items)},messages:rows.slice(0,60).reverse(),more:rows.length>60,disabled:lock(p,env,now)});
  }
  const p=await purchase.first();
  if(!p)return error('Order not found.',404);
  if(post&&path==='/api/reply')return reply(q,p,data,env,now,s.staff,transport);
  if(post&&path==='/api/case'&&['help','review','resolved'].includes(p.bucket)&&typeof data.resolve==='boolean'){
    const changed=await q(`INSERT INTO nx_panel_cases(oid,handled,staff,last_in)
       SELECT id,?,?,replied FROM purchases WHERE id=? AND replied=? AND state=?
       ON CONFLICT(oid) DO UPDATE SET handled=excluded.handled,staff=excluded.staff,last_in=excluded.last_in`,
       data.resolve?now:0,s.staff,id,data.replied??-1,p.state).run();
    return changed.meta.changes?json({ok:true}):error('Refresh to see new messages.',409);
  }
  return error('Not available.',404);
}
export async function handle(req,env,now=Date.now(),transport=(url,init)=>globalThis.fetch(url,init)){
  let response;
  try{response=await route(req,env,now,transport);}
  catch{response=error('Desk unavailable. Refresh before retrying.',503);}
  const out=new Response(response.body,response);
  const headers={
    'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
    'X-Frame-Options':'DENY','X-Robots-Tag':'noindex, nofollow','Permissions-Policy':'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy':"default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"
  };
  for(const [k,v] of Object.entries(headers))out.headers.set(k,v);
  return out;
}
export default {fetch:(req,env)=>handle(req,env)};
