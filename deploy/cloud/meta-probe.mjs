// A single read-only Graph API check per deployment ticket, isolated from Shopify sync.
// No outbound messages, webhook changes, queue leases or customer identifiers.
export const SENDER_ID='1543368302191108';
const fields='display_phone_number,status,platform_type';
const encoder=new TextEncoder();

export async function checkSender(env,transport=(url,init)=>globalThis.fetch(url,init)){
  const version=env.META_API_VERSION;
  if(!/^v\d+\.\d+$/.test(version)||!env.META_ACCESS_TOKEN||!env.META_APP_SECRET)
    return 'MISSING_CONFIG';
  const key=await crypto.subtle.importKey('raw',encoder.encode(env.META_APP_SECRET),
    {name:'HMAC',hash:'SHA-256'},false,['sign']);
  const bytes=await crypto.subtle.sign('HMAC',key,encoder.encode(env.META_ACCESS_TOKEN));
  const proof=Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
  const url='https://graph.facebook.com/'+version+'/'+SENDER_ID+'?fields='+fields+'&appsecret_proof='+proof;
  try{
    const res=await transport(url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+env.META_ACCESS_TOKEN,'Accept':'application/json'}});
    if(res.status>=300 && res.status<400) return 'REDIRECT_BLOCKED';
    const data=await res.json().catch(()=>null);
    if(!res.ok) {
      const code=data?.error?.code;
      return 'HTTP_'+res.status+(Number.isSafeInteger(code)?'_META_'+code:'');
    }
    if(!data || data.id!==SENDER_ID || !String(data.display_phone_number||'').replace(/\D/g,'').endsWith('3937'))
      return 'SENDER_MISMATCH';
    if(data.platform_type!=='CLOUD_API'||data.status!=='CONNECTED')return 'NOT_CONNECTED';
    return 'PASS';
  }catch{ return 'META_NETWORK'; }
}

export async function probe(env,now=Date.now(),transport){
  const ticket=env.NX_PROBE;
  if(env.MODE!=='shadow'||!/^\w{32}$/.test(ticket||''))return 'disabled';
  const db=env.DB;
  const previous=await db.prepare('SELECT ticket,result,checked FROM nx_meta_probe WHERE id=1').first();
  if(previous?.ticket===ticket && (previous.result!=='CHECKING'||now-previous.checked<120000))return previous.result;
  const claim=await db.prepare(`INSERT INTO nx_meta_probe(id,ticket,result,checked)
    SELECT 1,?,'CHECKING',? FROM control WHERE id=1 AND since=0
    ON CONFLICT(id) DO UPDATE SET ticket=excluded.ticket,result='CHECKING',checked=excluded.checked
    WHERE ticket<>excluded.ticket OR (result='CHECKING' AND checked<?)`).bind(ticket,now,now-120000).run();
  if(!claim.meta.changes)return 'skipped';
  const result=await checkSender(env,transport);
  await db.prepare('UPDATE nx_meta_probe SET result=?,checked=? WHERE id=1 AND ticket=? AND checked=?')
    .bind(result,Date.now(),ticket,now).run();
  return result;
}
