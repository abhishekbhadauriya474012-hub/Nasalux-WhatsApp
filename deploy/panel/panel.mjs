import {SENDER_ID} from '../cloud/meta-probe.mjs';

const DAY=86400000, lifetime=12*3600, cookie='__Host-nxdesk';
const json=(data,status=200,headers={})=>Response.json(data,{status,headers});
const fail=(status,message)=>json({error:message},status);
const enc=new TextEncoder();
export async function digest(value){
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(value))),c=>c.toString(16).padStart(2,'0')).join('');
}
const keyFor=(env,role)=>role==='owner'?env.OWNER_HASH:role==='partner'?env.PARTNER_HASH:null;
function secure(res){
  const out=new Response(res.body,res);
  const headers={
    'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
    'X-Frame-Options':'DENY','X-Robots-Tag':'noindex, nofollow','Permissions-Policy':'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy':"default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"
  };
  for(const [key,value] of Object.entries(headers))out.headers.set(key,value);
  return out;
}
const setCookie=(v,age)=>({'Set-Cookie':cookie+'='+v+'; Path=/; Max-Age='+age+'; Secure; HttpOnly; SameSite=Strict'});
const query=db=>(sql,...args)=>args.length?db.prepare(sql).bind(...args):db.prepare(sql);
async function login(req,env,q,data,now){
  const role=data.role;
  if(!(await env.LOGIN_LIMIT.limit({key:req.headers.get('CF-Connecting-IP')||'unknown'})).success)return fail(429,'Try again in a minute.');
  const expected=keyFor(env,role);
  if(!expected||!/^\w{64}$/.test(expected)||typeof data.key!=='string'||!/^[-_a-zA-Z0-9]{32}$/.test(data.key)||
    await digest(data.key)!==expected)return fail(401,'Check your account and access key.');
  const value=crypto.randomUUID()+crypto.randomUUID();
  await env.DB.batch([
    q('DELETE FROM nx_panel_sessions WHERE expires<=?',now),
    q('INSERT INTO nx_panel_sessions VALUES(?,?,?,?)',await digest(value),role,await digest(expected),now+lifetime*1000)
  ]);
  return json({role},200,setCookie(value,lifetime));
}
async function session(req,env,q,now){
  const v=req.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-nxdesk=([\da-f-]{72})(?:;|$)/)?.[1];
  if(!v)return;
  const s=await q('SELECT * FROM nx_panel_sessions WHERE sid=? AND expires>?',await digest(v),now).first();
  const expected=s&&keyFor(env,s.staff);
  if(expected&&await digest(expected)===s.generation)return s;
}

const base=` FROM purchases p LEFT JOIN nx_panel_cases r ON r.oid=p.id `;
const group=`CASE
 WHEN p.state IN ('CUSTOMER_SUPPORT','ON_HOLD','NEEDS_ACTION','NEEDS_HELP','NO_RESPONSE') AND r.handled>0 AND r.last_in=p.replied THEN 'resolved'
 WHEN p.state IN ('CUSTOMER_SUPPORT','NEEDS_HELP') THEN 'help'
 WHEN p.state IN ('ON_HOLD','NEEDS_ACTION','NO_RESPONSE') THEN 'review'
 WHEN p.state IN ('CONFIRMED','CUSTOMER_CONFIRMED') THEN 'confirmed'
 WHEN p.state IN ('AWAITING_CONFIRMATION','PENDING_CONFIRMATION') THEN 'waiting'
 ELSE 'other' END`;
const cols='p.id,p.number,p.customer,p.created,p.amount,p.state,p.reason,p.attempts,p.due,p.replied,p.consent,'+group+' AS bucket';
const hasChat='EXISTS (SELECT 1 FROM chats h WHERE h.oid=p.id)';
const lastMessage='(SELECT MAX(h.stamp) FROM chats h WHERE h.oid=p.id)';
function label(row){
  if(row.state==='AUTOMATION_OFF')row.reason='Outside the active sending window or excluded';
  return row;
}
async function list(q,params,now,role){
  const view=params.get('view')||'orders', bucket=params.get('bucket')||'all';
  const days=Number(params.get('days')||0);
  const offset=Math.min(100000,Math.max(0,Number(params.get('offset'))||0))|0;
  const search=(params.get('q')||'').trim().slice(0,80).toLowerCase();
  const start=Math.floor((now+19800000)/DAY)*DAY-19800000;
  const floor=[1,7,30].includes(days)?start-(days-1)*DAY:0;
  const clauses=['p.created>=?'],args=[floor];
  if(search){
    clauses.push('(instr(lower(p.customer),?) OR instr(lower(p.number),?) OR instr(p.phone,?))');
    args.push(search,search,search);
  }
  if(view==='inbox')clauses.push(hasChat);
  if(view==='support')clauses.push("("+group+") IN ('help','review')");
  if(bucket!=='all'){clauses.push('('+group+')=?');args.push(bucket);}
  const where=base+' WHERE '+clauses.join(' AND ');
  const sort=view==='orders'?'p.created DESC': 'MAX(p.created,COALESCE('+lastMessage+',0)) DESC';
  const rows=(await q(`SELECT ${cols},substr(p.phone,-4) AS tail,
    (SELECT h.body FROM chats h WHERE h.oid=p.id ORDER BY h.stamp DESC,h.rowid DESC LIMIT 1) AS preview,
    (SELECT h.status FROM chats h WHERE h.oid=p.id AND h.kind<>'in' ORDER BY h.stamp DESC,h.rowid DESC LIMIT 1) AS delivery,
    ${lastMessage} AS activity ${where} ORDER BY ${sort},p.id LIMIT 21 OFFSET ?`,...args,offset).all()).results;
  const counts=(await q('SELECT '+group+' AS bucket,count(*) AS n'+base+'WHERE p.created>=? GROUP BY bucket',floor).all()).results;
  const health=await q("SELECT since,last_sync,last_inbound,issue<>'' AS problem,page IS NOT NULL AS busy FROM control WHERE id=1").first();
  const trend=(await q('SELECT CAST((created-?)/86400000 AS INTEGER) AS day,count(*) AS n FROM purchases WHERE created>=? GROUP BY day',start-6*DAY,start-6*DAY).all()).results;
  const unassigned=await q("SELECT count(*) AS n FROM chats WHERE oid='unassigned'").first();
  return json({role,health,now,counts,trend,unassigned:unassigned.n,more:rows.length>20,rows:rows.slice(0,20).map(label)});
}
function locked(p,now,env){
  if(!env.META_ACCESS_TOKEN||!/^v\d+\.\d+$/.test(env.META_API_VERSION))return 'Manual messaging is unavailable.';
  if(!p.consent||p.blocked||p.state==='OPTED_OUT')return 'WhatsApp consent unavailable or withdrawn.';
  if(!/^\+91[6-9]\d{9}$/.test(p.phone)||p.phone===env.EXCLUDED_PHONE||p.phone===env.SENDER_PHONE||
      ['PREPAID','CANCELLED'].includes(p.state))return 'Replies unavailable for this order.';
  if(!p.replied||!p.verified||p.replied>now)return 'Waiting for a customer message on this order.';
  if(now-p.replied>=DAY)return '24h window closed. Wait for a new customer message.';
  return '';
}
const verified="EXISTS(SELECT 1 FROM chats h WHERE h.oid=p.id AND h.kind='in' AND h.status='RECEIVED' AND h.event IS NOT NULL AND h.stamp=p.replied)";
async function order(q,id){
  return q(`SELECT ${cols},p.items,p.phone,p.history,r.staff AS handledBy,${verified} AS verified,
    EXISTS(SELECT 1 FROM optouts WHERE phone=p.phone) AS blocked ${base} WHERE p.id=?`,id).first();
}
async function detail(q,id,env,now,params){
  const p=await order(q,id);
  if(!p)return fail(404,'Order not found.');
  const before=Number(params.get('before'))||Number.MAX_SAFE_INTEGER;
  const cursor=Number(params.get('cursor'))||Number.MAX_SAFE_INTEGER;
  const history=(await q(`SELECT rowid AS seq,kind,body,status,stamp,actor FROM chats
    WHERE oid=? AND (stamp<? OR (stamp=? AND rowid<?)) ORDER BY stamp DESC,rowid DESC LIMIT 61`,id,before,before,cursor).all()).results;
  const messages=history.slice(0,60).reverse();
  for(const m of messages)if(m.status==='SENDING'&&now-m.stamp>120000)m.status='UNKNOWN';
  return json({order:{...label(p),items:JSON.parse(p.items)},messages,more:history.length>60,disabled:locked(p,now,env),now});
}
async function reply(q,p,data,env,now,role,transport){
  const text=typeof data.text==='string'?data.text.trim():'';
  if(!text||text.length>4096||!/^[-a-f0-9]{36}$/.test(data.requestId||''))return fail(400,'Check message text and retry.');
  const reason=locked(p,now,env);
  if(reason)return fail(409,reason);
  if(data.replied!==p.replied)return fail(409,'New customer message. Refresh this chat first.');
  const k='desk:'+data.requestId;
  // Claim once. Only the database can supply the recipient, never the browser.
  const claim=await q(`INSERT OR IGNORE INTO chats(k,oid,kind,body,status,stamp,actor)
    SELECT ?,p.id,'owner_manual_reply',?,'SENDING',?,? FROM purchases p
    WHERE p.id=? AND p.phone=? AND p.replied=? AND p.state=? AND p.consent=1 AND ${verified}
    AND NOT EXISTS(SELECT 1 FROM optouts WHERE phone=p.phone)
    AND NOT EXISTS(SELECT 1 FROM chats h WHERE h.oid=p.id AND h.kind='owner_manual_reply'
      AND (h.status='SENDING' OR (h.stamp>? AND h.body=? AND h.status<>'FAILED')))`,
    k,text,now,role,p.id,p.phone,p.replied,p.state,now-30000,text).run();
  if(!claim.meta.changes)return fail(409,'Already submitted or order changed. Refresh the chat.');
  let event=null,status='UNKNOWN';
  try{
    const res=await transport('https://graph.facebook.com/'+env.META_API_VERSION+'/'+SENDER_ID+'/messages',{
      method:'POST',redirect:'manual',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+env.META_ACCESS_TOKEN,'Content-Type':'application/json'},
      body:JSON.stringify({messaging_product:'whatsapp',to:p.phone.slice(1),type:'text',text:{body:text,preview_url:false}})
    });
    const id=(await res.json().catch(()=>null))?.messages?.[0]?.id;
    if(res.ok&&typeof id==='string'&&id){event=id;status='SENT';}
    else if(res.status>=400&&res.status<500&&res.status!==408)status='FAILED';
  }catch{}
  await q('UPDATE chats SET status=?,event=? WHERE k=?',status,event,k).run();
  if(status!=='SENT')return fail(502,status==='FAILED'?'Meta rejected the message.':'Outcome unknown. Check before resending.');
  return json({status});
}

async function route(req,env,now,transport){
  const url=new URL(req.url),path=url.pathname,post=req.method==='POST';
  if(!path.startsWith('/api/')){
    if(req.method!=='GET'&&req.method!=='HEAD')return fail(405,'Method not allowed.');
    return env.ASSETS.fetch(req);
  }
  if(url.protocol!=='https:'||(!post&&req.method!=='GET')||req.headers.get('X-Nasalux')!=='desk'||
    (post&&(req.headers.get('Origin')!==url.origin||req.headers.get('Content-Type')!=='application/json')))
    return fail(403,'Invalid request.');
  const q=query(env.DB);
  let data={};
  if(post){
    if(Number(req.headers.get('Content-Length'))>26000)return fail(413,'Request too large.');
    try{data=await req.json();}catch{return fail(400,'Invalid request.');}
    if(!data||typeof data!=='object')return fail(400,'Invalid request.');
    if(path==='/api/login')return login(req,env,q,data,now);
  }
  const s=await session(req,env,q,now);
  if(!s)return fail(401,'Sign in to continue.');
  if(post&&path==='/api/logout'){
    await q('DELETE FROM nx_panel_sessions WHERE sid=?',s.sid).run();
    return json({},200,setCookie('',0));
  }
  if(!post&&path==='/api/orders')return list(q,url.searchParams,now,s.staff);
  if(!post&&path==='/api/unassigned'){
    const offset=Math.max(0,Number(url.searchParams.get('offset'))|0);
    const messages=(await q("SELECT actor,body,stamp FROM chats WHERE oid='unassigned' ORDER BY stamp DESC,rowid DESC LIMIT 41 OFFSET ?",offset).all()).results;
    return json({messages:messages.slice(0,40),more:messages.length>40});
  }
  const id=post?data.id:url.searchParams.get('id');
  if(typeof id!=='string'||!/^[-\w]{1,100}$/.test(id))return fail(400,'Invalid order.');
  if(!post&&path==='/api/order')return detail(q,id,env,now,url.searchParams);
  const p=await order(q,id);
  if(!p)return fail(404,'Order not found.');
  if(post&&path==='/api/reply')return reply(q,p,data,env,now,s.staff,transport);
  if(post&&path==='/api/case'&&['help','review','resolved'].includes(p.bucket)&&typeof data.resolve==='boolean'){
    const changed=await q(`INSERT INTO nx_panel_cases(oid,handled,staff,last_in)
       SELECT id,?,?,replied FROM purchases WHERE id=? AND replied=? AND state=?
       ON CONFLICT(oid) DO UPDATE SET handled=excluded.handled,staff=excluded.staff,last_in=excluded.last_in`,
       data.resolve?now:0,s.staff,id,data.replied??-1,p.state).run();
    return changed.meta.changes?json({ok:true}):fail(409,'Refresh to see new messages.');
  }
  return fail(404,'Not available.');
}
export async function handle(req,env,now=Date.now(),transport=(url,init)=>globalThis.fetch(url,init)){
  try{return secure(await route(req,env,now,transport));}
  catch{return secure(fail(503,'Desk unavailable. Refresh before retrying.'));}
}
export default {fetch:(req,env)=>handle(req,env)};
