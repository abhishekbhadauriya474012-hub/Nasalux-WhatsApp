import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';
import { loadConfig } from './config.ts';
import { createDatabase } from './db.ts';
import { stagingServices, NASALUX_SENDER_ID } from './staging.ts';
import { cloudflareInbox } from './integrations/cloudflareQueue.ts';
import { getRealtimeHub } from './realtime.ts';
import { createStagingPoller } from './outboundQueue.ts';
import { ShopifySync } from './integrations/shopifySync.ts';

const folder = path.resolve('data','staging');
fs.mkdirSync(folder,{recursive:true});
const filename = path.join(folder,'settings.env');
if (!fs.existsSync(filename)) {
  const secret = () => randomBytes(32).toString('hex');
  fs.writeFileSync(filename, [
    '# Private settings. Edit locally and save before starting staging.',
    'STAGING_PHONE=', 'META_ACCESS_TOKEN=', 'META_PHONE_NUMBER_ID=', 'META_APP_SECRET=',
    'META_WEBHOOK_VERIFY_TOKEN='+secret(), 'META_API_VERSION=', 'META_TEMPLATE_LANGUAGE=en',
    'META_TEMPLATE_NAME=nasalux_cod_order_confirm', 'META_CONFIRMED_TEMPLATE_NAME=nasalux_cod_order_confirmed',
    'DASHBOARD_ADMIN_PASSWORD='+secret(), 'DASHBOARD_SESSION_SECRET='+secret(), ''
  ].join('\n'),{flag:'wx',mode:0o600});
}
const settings = parseEnv(fs.readFileSync(filename,'utf8')) as Record<string,string>;
// A sender change must never inherit queued messages or test reminders.
const nasalux = process.argv.includes('--nasalux-3937');
const storage = nasalux ? path.join(folder,'nasalux-3937') : folder;
if (nasalux) {
  if (fs.existsSync(path.join(storage,'cloud-owner.lock'))) {
    console.error('Cloud migration started. Local 3937 sending is locked to prevent duplicate messages.');
    process.exit(2);
  }
  settings.META_PHONE_NUMBER_ID = NASALUX_SENDER_ID;
  fs.mkdirSync(storage,{recursive:true});
}
const required = ['STAGING_PHONE','META_ACCESS_TOKEN','META_PHONE_NUMBER_ID','META_APP_SECRET','META_WEBHOOK_VERIFY_TOKEN',
  'META_API_VERSION','META_TEMPLATE_LANGUAGE','DASHBOARD_ADMIN_PASSWORD','DASHBOARD_SESSION_SECRET'];
const missing = required.filter(k => !settings[k]?.trim());
if (missing.length) {
  console.error('Edit data/staging/settings.env locally. Missing fields: '+missing.join(', '));
  process.exit(2);
}
if (!/^\+[1-9]\d{7,14}$/.test(settings.STAGING_PHONE) || !/^v\d+\.\d+$/.test(settings.META_API_VERSION) || !/^\d+$/.test(settings.META_PHONE_NUMBER_ID)) {
  console.error('Check STAGING_PHONE (+countrycode...), META_API_VERSION (vNN.0) and numeric META_PHONE_NUMBER_ID.');
  process.exit(2);
}
const config=loadConfig({mode:'live',stagingRecipient:settings.STAGING_PHONE,host:'127.0.0.1',port:3110,
  publicBaseUrl:'http://127.0.0.1:3110',trustProxy:false,dbPath:path.join(storage,'orders.db'),backupDir:path.join(storage,'backups'),
  meta:{accessToken:settings.META_ACCESS_TOKEN,phoneNumberId:settings.META_PHONE_NUMBER_ID,appSecret:settings.META_APP_SECRET,
    webhookVerifyToken:settings.META_WEBHOOK_VERIFY_TOKEN,apiVersion:settings.META_API_VERSION,
    templateName:settings.META_TEMPLATE_NAME || 'nasalux_order_confirmation',templateLanguage:settings.META_TEMPLATE_LANGUAGE,
    confirmedTemplateName:settings.META_CONFIRMED_TEMPLATE_NAME?.trim() || 'nasalux_cod_order_confirmed'},
  shopify:{shopDomain:'',accessToken:'',webhookSecret:'',apiVersion:''},
  hermes:{enabled:false,mode:'auto',endpoint:'',timeoutMs:5000,cliCommand:''},mailboxMode:'local',
  dashboardAuth:{enabled:true,adminPassword:settings.DASHBOARD_ADMIN_PASSWORD,sessionSecret:settings.DASHBOARD_SESSION_SECRET}});
if (nasalux) {
  const sender = await fetch('https://graph.facebook.com/'+config.meta.apiVersion+'/'+NASALUX_SENDER_ID+
    '?fields=display_phone_number,status,platform_type',{redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{Authorization:'Bearer '+config.meta.accessToken}});
  const info = await sender.json() as {display_phone_number?:string,status?:string,platform_type?:string};
  const number = '+'+String(info.display_phone_number ?? '').replace(/\D/g,'');
  if (!sender.ok || !number.endsWith('3937') || info.status !== 'CONNECTED' || info.platform_type !== 'CLOUD_API')
    throw Error('Meta has not confirmed a connected Cloud API sender ending in 3937. Check registration and permissions.');
  if (number===config.stagingRecipient) throw Error('Choose a test recipient different from the sender.');
  config.verifiedSender=number;
  console.log('Nasalux 3937 | Check Shopify orders for the COD automation switch. Meta fees may apply.');
}
const db=createDatabase(config.dbPath);
const hub=getRealtimeHub(db);
const inboxFile=path.join(folder,'cloudflare.env');
const useQueue=nasalux && fs.existsSync(inboxFile);
hub.queue.mode=useQueue ? 'cloudflare_queue' : 'webhook_direct';
const drain=useQueue ? cloudflareInbox(db,config,parseEnv(fs.readFileSync(inboxFile,'utf8')) as Record<string,string>) : undefined;
// The mirror stays read-only. Customer automation defaults to off and requires an authenticated opt-in.
const shopifyReader=nasalux ? new ShopifySync(path.join(storage,'shopify-read.db')) : undefined;
const services=stagingServices(db,config,fetch,drain,shopifyReader);
const dashboard=services.owner.listen(3110,'127.0.0.1');
const webhook=services.callback.listen(3111,'127.0.0.1');

const poller = createStagingPoller({
  db,
  hub,
  useQueue,
  tick: () => services.tick(),
  flush: () => services.flush(),
  onError: () => {
    console.error(useQueue
      ? 'Staging cycle failed. Check Cloudflare queue access, retry backlog and local orders.'
      : 'Staging worker error. Review the local order.');
  },
});

if (useQueue) {
  console.log('Nasalux 3937 | Cloudflare queue enabled. Check the queue before changing credentials.');
}
poller.start();
shopifyReader?.start();

function close(){
  shopifyReader?.stop();
  poller.stop();
  services.close();
  dashboard.close();
  webhook.close();
}
process.on('SIGINT',close);
process.on('SIGTERM',close);
console.log('Owner dashboard http://127.0.0.1:3110/ (user: owner). Webhook-only listener on 127.0.0.1:3111.');
