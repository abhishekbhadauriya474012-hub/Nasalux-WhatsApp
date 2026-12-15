import {readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {emitKeypressEvents} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';

const phoneId = '1543368302191108';
const appId = '29049871701381925';
const accountId = '1657109732764354';
const fields = 'display_phone_number,status,platform_type,code_verification_status';

// The PIN is never placed in argv, environment variables, logs, or files.
function readPin(prompt, tokenMode=false) {
  const input = process.stdin;
  if (!input.isTTY || !process.stdout.isTTY) throw Error('Open the registration launcher in a local terminal.');
  emitKeypressEvents(input);
  return new Promise((resolve,reject)=>{
    let pin = '';
    const done = () => {
      input.removeListener('keypress',key);
      input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
    };
    const key = (ch,k) => {
      if (k?.name==='escape' || (k?.ctrl && k.name==='c')) {
        done(); reject(Error('Cancelled.')); return;
      }
      if (k?.name==='return' || k?.name==='enter') {
        done(); resolve(pin); return;
      }
      if (k?.name==='backspace') pin = pin.slice(0,-1);
      else if (typeof ch==='string' && (tokenMode ? /^[\x20-\x7e]+$/ : /^\d$/).test(ch)) pin += ch;
    };
    input.setRawMode(true);
    input.on('keypress',key);
    process.stdout.write(prompt);
    input.resume();
  });
}

export async function registerSender(graph,ask=readPin) {
  const app = await graph('app?fields=id');
  if (app.id !== appId) throw Error('Wrong app. Use a token for Nasalux Order Confirmation.');
  const status = async () => {
    const info = await graph(phoneId+'?fields='+fields);
    if (info.id !== phoneId || !/^91\d{6}3937$/.test(String(info.display_phone_number).replace(/\D/g,'')))
      throw Error('Nasalux sender mismatch. No changes made.');
    console.log('Nasalux +91 ...3937',info.status,info.platform_type);
    return info;
  };
  const before = await status();
  if (before.status==='CONNECTED' && before.platform_type==='CLOUD_API') return true;
  if (before.status!=='PENDING' || before.code_verification_status!=='VERIFIED')
    throw Error('Check the number and SMS verification in WhatsApp Manager first.');
  console.log('Register 3937 for WhatsApp Cloud API. This does not send a message.');
  console.log('Use the existing two-step PIN if set, or choose a new one and save it securely. Do not enter an SMS OTP.');
  const pin = await ask('6-digit two-step PIN (hidden, Esc cancels): ');
  if (!/^\d{6}$/.test(pin) || pin!==await ask('Repeat PIN and press Enter to register: '))
    throw Error('PINs must match and contain six digits. No changes made.');
  const result = await graph(phoneId+'/register',{messaging_product:'whatsapp',pin});
  if (result.success!==true) throw Error('Registration not confirmed. Check WhatsApp Manager before retrying.');
  console.log('Meta accepted the registration request.');
  const after = await status();
  return after.status==='CONNECTED' && after.platform_type==='CLOUD_API';
}

function makeGraph(version,token) {
  return async(path,body)=>{
    let r;
    try {
      r=await fetch('https://graph.facebook.com/'+version+'/'+path,{
        method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(25000),
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
        body:body?JSON.stringify(body):undefined});
    } catch { throw Error('Network error. Check phone status before retrying.'); }
    const json=await r.json().catch(()=>null);
    if (!json || !r.ok || json.error) {
      const code=Number(json?.error?.code)||0;
      const sub=Number(json?.error?.error_subcode)||0;
      const hints={10:'Access denied.',100:'Invalid request or unavailable operation.',
        190:'Token invalid or expired.',200:'Permission denied.',133005:'Two-step PIN mismatch.',
        133016:'Registration attempt limit. Stop retrying.'};
      const stage=path.split('?')[0].split('/').at(-1);
      throw Error('Meta '+stage+' HTTP '+r.status+', code '+code+(sub?', subcode '+sub:'')+'. '+
        (hints[code] || 'Check WhatsApp Manager before retrying.'));
    }
    return json;
  };
}

async function checkCallback(graph,verifyToken) {
  const url=readFileSync(new URL('../data/staging/callback-url.txt',import.meta.url),'utf8').trim();
  const {webhook_configuration:hooks}=await graph(phoneId+'?fields=webhook_configuration');
  if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/webhooks\/whatsapp$/.test(url) ||
      hooks?.application!==url || Object.values(hooks).some(v=>v && v!==url) || !verifyToken)
    throw Error('Callback changed. Check the Nasalux app webhook in Meta first.');
  const challenge=randomUUID();
  const params=new URLSearchParams({'hub.mode':'subscribe','hub.challenge':challenge,'hub.verify_token':verifyToken});
  const options={redirect:'error',signal:AbortSignal.timeout(15000)};
  const local=await fetch('http://127.0.0.1:3111/webhooks/whatsapp?'+params,options);
  if (!local.ok || await local.text()!==challenge || (await fetch(url,options)).status!==403)
    throw Error('Check the local webhook and the Cloudflare window.');
}

export async function linkIfMissing(graph,check) {
  const endpoint=accountId+'/subscribed_apps';
  const linked=async()=>{
    const result=await graph(endpoint);
    if (!Array.isArray(result?.data)) throw Error('Cannot read app subscriptions.');
    const ids=result.data.map(x=>x?.whatsapp_business_api_data?.id ?? x?.id);
    if (ids.includes(appId)) return true;
    if (result.paging?.next || ids.some(id=>typeof id!=='string'||!/^\d+$/.test(id)))
      throw Error('Incomplete app subscription list. Nothing changed.');
    return false;
  };
  if (await linked()) return 'Webhook subscription already present.';
  await check();
  if ((await graph(endpoint,{})).success!==true || !(await linked()))
    throw Error('Webhook subscription not confirmed. Check status before retrying.');
  return 'Webhook subscription verified.';
}

export async function setup(graph,check,ask=readPin) {
  if ((await graph('app?fields=id')).id!==appId) throw Error('Select Nasalux Order Confirmation.');
  const perms=(await graph('me/permissions')).data;
  for (const permission of ['whatsapp_business_management','whatsapp_business_messaging']) {
    if (!perms?.some(p=>p.permission===permission && p.status==='granted'))
      throw Error('Missing '+permission+'. Generate a temporary token in Meta API Setup.');
  }
  const numbers=await graph(accountId+'/phone_numbers?fields=id');
  if (!numbers.data?.some(n=>n.id===phoneId)) throw Error('Select the Nasalux account containing 3937 in API Setup.');
  if (!await registerSender(graph,ask)) {
    console.log('Still pending. Wait for Connected in WhatsApp Manager.');
    return;
  }
  console.log('Cloud API connected. Checking the Nasalux webhook subscription.');
  console.log(await linkIfMissing(graph,check));
}

async function run() {
  const cfg = parseEnv(readFileSync(new URL('../data/staging/settings.env',import.meta.url),'utf8'));
  if (!/^v\d+\.\d+$/.test(cfg.META_API_VERSION) || !cfg.META_ACCESS_TOKEN) throw Error('Check staging credentials.');
  let graph=makeGraph(cfg.META_API_VERSION,cfg.META_ACCESS_TOKEN);
  const permissions=await graph('me/permissions').catch(()=>null);
  if (!permissions?.data?.some(p=>p.permission==='whatsapp_business_management' && p.status==='granted')) {
    console.log('Meta API Setup > Nasalux Order Confirmation > Generate access token for Nasalux (3937).');
    console.log('Paste the temporary token here only. It will not be saved or replace your permanent token.');
    const token=(await readPin('Temporary access token (hidden, Ctrl+V then Enter): ',true)).trim();
    if (!/^[A-Za-z0-9_.~+\/-]{30,4096}={0,2}$/.test(token)) throw Error('Invalid token format. Copy only the token.');
    graph=makeGraph(cfg.META_API_VERSION,token);
  }
  console.log('Setup checks 3937 and links the Nasalux app webhook only if missing. No messages are sent.');
  await setup(graph,()=>checkCallback(graph,cfg.META_WEBHOOK_VERIFY_TOKEN));
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  run().catch(e=>{console.error(e.message);process.exitCode=1;});
