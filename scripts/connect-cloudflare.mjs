import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {cloudflareInbox} from '../dist/src/integrations/cloudflareQueue.js';
import {loadConfig} from '../dist/src/config.js';

const account='9eb7e253cb7bd6291dbd35d1fc91cec3', queue='1f061cbe0522402a964fba8c6992bd36';
const endpoint='https://nasalux-wa-3937.abhishekbhadauriyaofficial.workers.dev/webhooks/whatsapp';
const folder='data/staging/', file=folder+'cloudflare.env';
const options=()=>({redirect:'error',signal:AbortSignal.timeout(15000)});

async function readToken(){
  const input=process.stdin;
  if(!input.isTTY) throw Error('Open Connect-Cloudflare.cmd directly');
  console.log('Paste Cloudflare Queues token here and press Enter. Input stays hidden. Esc cancels.');
  input.setRawMode(true);
  try {
    let value='';
    for await(const part of input.iterator({destroyOnReturn:false})){
      for(const c of part.toString()){
        if(c==='\r'||c==='\n')return value.trim();
        if(c==='\x03'||c==='\x1b')throw Error('Cancelled');
        if(c==='\b'||c==='\x7f')value=value.slice(0,-1);
        else if(value.length<512)value+=c;
      }
    }
    throw Error('No input');
  } finally {input.setRawMode(false);input.pause();}
}

export async function testConnection(db,config,receiver,transport=fetch){
  const challenge=randomUUID();
  const query=new URLSearchParams({'hub.mode':'subscribe','hub.challenge':challenge,
    'hub.verify_token':config.meta.webhookVerifyToken});
  if((await transport(endpoint,options())).status!==403)throw Error('Expected a protected endpoint');
  const check=await transport(endpoint+'?'+query,options());
  if(!check.ok||await check.text()!==challenge)throw Error('Verification challenge failed');
  const payload=JSON.stringify({object:'whatsapp_business_account',entry:[{id:randomUUID(),changes:[
    {field:'messages',value:{metadata:{phone_number_id:'123456123'},messaging_product:'whatsapp',messages:[]}}
  ]}]});
  const signature=createHmac('sha256',config.meta.appSecret).update(payload).digest('hex');
  const posted=await transport(endpoint,{...options(),method:'POST',body:payload,
    headers:{'content-type':'application/json','x-hub-signature-256':'sha256='+signature}});
  if(!posted.ok||await posted.text()!=='QUEUED')throw Error('Signed test rejected');
  const drain=cloudflareInbox(db,config,receiver,transport);
  const id=createHash('sha256').update(payload).digest('hex');
  const lookup=db.prepare("SELECT 1 FROM webhook_events WHERE provider='meta_whatsapp' AND event_id=? AND signature_valid=1 AND status='PROCESSED'");
  for(let i=0;i<12;i++){
    await drain();
    if(lookup.get(id))return true;
    await wait(2500);
  }
  throw Error('No matching sample');
}

async function main(){
  let step='Check local staging settings';
  try{
    const s=parseEnv(readFileSync(folder+'settings.env','utf8'));
    if(!s.META_APP_SECRET||!s.META_WEBHOOK_VERIFY_TOKEN||!s.STAGING_PHONE)throw Error();
    const existing=existsSync(file);
    step='Check Cloudflare token and Queues Edit permission';
    const token=existing?parseEnv(readFileSync(file,'utf8')).CF_QUEUE_TOKEN:await readToken();
    if(!token||!/^[-_A-Za-z0-9.]{25,512}$/.test(token))throw Error();
    const receiver={CF_ACCOUNT_ID:account,CF_QUEUE_ID:queue,CF_QUEUE_TOKEN:token};
    const response=await fetch('https://api.cloudflare.com/client/v4/accounts/'+account+'/queues/'+queue,
      {...options(),headers:{Authorization:'Bearer '+token}});
    const info=await response.json();
    if(!response.ok||!info.success||info.result?.queue_name!=='nasalux-wa-3937')throw Error();
    if(!existing)writeFileSync(file,Object.entries(receiver).map(([k,v])=>k+'='+v+'\n').join(''),{flag:'wx',mode:0o600});
    console.log('Queue access verified. Testing webhook delivery. No WhatsApp messages will be sent.');
    step='Check Worker secrets, queue binding, pull access and local database';
    const db=new DatabaseSync(folder+'nasalux-3937/orders.db',{open:false});
    if(!existsSync(folder+'nasalux-3937/orders.db'))throw Error();
    db.open();
    try{
      db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
      const config=loadConfig({mode:'live',stagingRecipient:s.STAGING_PHONE,
        dashboardAuth:{enabled:true,adminPassword:s.DASHBOARD_ADMIN_PASSWORD,sessionSecret:s.DASHBOARD_SESSION_SECRET},
        meta:{phoneNumberId:'1543368302191108',appSecret:s.META_APP_SECRET,webhookVerifyToken:s.META_WEBHOOK_VERIFY_TOKEN}});
      await testConnection(db,config,receiver);
    } finally {db.close();}
    console.log('PASS - signed Worker event processed in Nasalux 3937. Meta callback unchanged.');
  }catch(e){
    const code=e.cause?.code||e.code;
    console.error('Setup incomplete. '+step+(/^[A-Z_]{3,32}$/.test(code)?' ('+code+')':'')+'.');
    process.exitCode=1;
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
