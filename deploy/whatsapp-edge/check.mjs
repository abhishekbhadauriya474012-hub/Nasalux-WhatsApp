import { createHmac, createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

const hostname = process.argv[2] || '';
if (!/^nasalux-wa-3937\.[a-z0-9-]+\.workers\.dev$/.test(hostname))
  throw Error('Use only your deployed Worker hostname, with no protocol or path.');
const url = 'https://' + hostname + '/webhooks/whatsapp';
const opts = () => ({redirect:'error',signal:AbortSignal.timeout(12000)});
if ((await fetch(url,opts())).status !== 403) throw Error('Unexpected callback response.');
const { META_APP_SECRET } = parseEnv(readFileSync('data/staging/settings.env','utf8'));
if (!META_APP_SECRET) throw Error('Missing local app secret.');
const db = new DatabaseSync('data/staging/nasalux-3937/orders.db',{readOnly:true});
try {
  const body = JSON.stringify({object:'whatsapp_business_account', entry:[{id:randomUUID(), changes:[
    {field:'messages',value:{messaging_product:'whatsapp',metadata:{phone_number_id:'123456123'},messages:[]}}
  ]}]});
  const id = createHash('sha256').update(body).digest('hex');
  const sig = createHmac('sha256',META_APP_SECRET).update(body).digest('hex');
  const response = await fetch(url,{...opts(),method:'POST',body,
    headers:{'Content-Type':'application/json','X-Hub-Signature-256':'sha256='+sig}});
  if (response.status!==200 || (await response.text())!=='QUEUED') throw Error('Enqueue failed. Keep current callback.');
  const find = db.prepare("SELECT status FROM webhook_events WHERE event_id=? AND provider='meta_whatsapp' AND signature_valid=1");
  for(let tries=0;tries<30 && !find.get(id);tries++) await delay(2000);
  if (find.get(id)?.status !== 'PROCESSED') throw Error('No processed sample in 60 seconds. Check queue and receiver before switching.');
  console.log('Signed sample processed by Nasalux 3937. Verified callback URL: '+url);
} finally { db.close(); }
