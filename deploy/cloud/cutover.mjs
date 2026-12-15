import {readFileSync,writeFileSync,existsSync,mkdtempSync,unlinkSync,rmdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,createHmac} from 'node:crypto';
import {createServer} from 'node:net';
import {DatabaseSync} from 'node:sqlite';
import {parseEnv} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {receiver,moveReceiver,queueClient,WORKER,ACCOUNT} from './handoff.mjs';
import {SENDER_ID} from './meta-probe.mjs';
import {snapshot} from './snapshot.mjs';

const folder='../../data/staging/', storage=folder+'nasalux-3937/',lock=storage+'cloud-owner.lock';
const read=name=>parseEnv(readFileSync(folder+name,'utf8'));
const stateQuery=`SELECT c.since,c.last_sync,c.issue,c.page IS NOT NULL AS more,p.result,p.checked,
 (SELECT count(*) FROM purchases) AS orders,(SELECT count(*) FROM chats) AS chats
 FROM control c LEFT JOIN nx_meta_probe p ON p.id=c.id WHERE c.id=1`.replace(/\s+/g,' ');
const rolloutQuery='SELECT release,ready,checked FROM nx_rollout WHERE id=1';
export const activateSQL=`UPDATE control SET since=(unixepoch()+1)*1000 WHERE id=1 AND since=0
 AND page IS NULL AND issue='' AND lease=0 AND last_sync>unixepoch()*1000-180000
 AND EXISTS(SELECT 1 FROM nx_rollout WHERE id=1 AND ready='PASS' AND checked>unixepoch()*1000-180000)`.replace(/\s+/g,' ');

function checkLocal(){
  const db=new DatabaseSync(storage+'orders.db',{readOnly:true});
  try {
    const pending=db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE reminders_stopped=0 AND next_reminder_at IS NOT NULL`).get().n;
    const claimed=db.prepare(`SELECT COUNT(*) AS n FROM staging_claims WHERE outcome='sending'`).get().n;
    const unsent=db.prepare(`SELECT COUNT(*) AS n FROM messages m WHERE direction='OUTBOUND' AND delivery_status='QUEUED'
      AND NOT EXISTS(SELECT 1 FROM staging_claims s WHERE s.message_id=m.id)`).get().n;
    if(pending||claimed||unsent)throw Error('Stopped: laptop has pending work. Review before cutover.');
  }finally{db.close();}
}

async function sender(settings){
  const {META_API_VERSION:v,META_ACCESS_TOKEN:token,STAGING_PHONE:excluded}=settings;
  if(!/^v\d+\.\d+$/.test(v)||!token||!/^\+\d{8,15}$/.test(excluded)||
    settings.META_TEMPLATE_NAME!=='nasalux_cod_order_confirm'||settings.META_TEMPLATE_LANGUAGE!=='en'||
    (settings.META_CONFIRMED_TEMPLATE_NAME||'nasalux_cod_order_confirmed')!=='nasalux_cod_order_confirmed')
    throw Error('Stopped: settings or templates do not match 3937');
  const proof=createHmac('sha256',settings.META_APP_SECRET).update(token).digest('hex');
  const result=await fetch('https://graph.facebook.com/'+v+'/'+SENDER_ID+'?fields=display_phone_number,status,platform_type&appsecret_proof='+proof,{
    headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(20000),redirect:'error'});
  const data=await result.json();
  const phone='+'+String(data.display_phone_number||'').replace(/\D/g,'');
  if(!result.ok||data.id!==SENDER_ID||data.status!=='CONNECTED'||data.platform_type!=='CLOUD_API'||
      !/^\+\d{6,11}3937$/.test(phone)||phone===excluded)throw Error('Stopped: verify 3937 sender');
  return phone;
}
async function holdPort(port){
  const s=createServer(socket=>socket.destroy());
  await new Promise((resolve,reject)=>{
    s.once('error',()=>reject(Error('Stopped: close the local 3937 server first (port '+port+').')));
    s.listen(port,'127.0.0.1',resolve);
  });
  return s;
}

export async function cutover(cli,statusOnly){
  const cfg=JSON.parse(readFileSync('wrangler.live.jsonc','utf8'));
  if(cfg.name!==WORKER||cfg.account_id!==ACCOUNT||cfg.main!=='live.mjs'||cfg.workers_dev!==false||
     cfg.preview_urls!==false||cfg.routes||cfg.route||cfg.queues||cfg.vars.MODE!=='live'||
     cfg.d1_databases?.[0]?.database_id!=='83cba20b-5ad8-4756-b858-c398d362e639')
    throw Error('Stopped: unexpected live config');
  // All SQL strings are fixed, except the internally generated random hex release ID.
  const sql=command=>{
    if(/["%\r\n]/.test(command))throw Error('Invalid command');
    return JSON.parse(cli('d1 execute nasalux-3937-cloud --remote --json --command="'+command+'"',
      {step:'D1 operation'}))[0].results?.[0];
  };
  const api=queueClient(read('cloudflare.env'));
  const before=sql(stateQuery);
  if(!before)throw Error('Stopped: missing D1 control');
  const receiverNow=await receiver(api);
  if(statusOnly||before.since){
    console.log({since:before.since,issue:before.issue,lastSync:before.last_sync,
      receiver:typeof receiverNow==='string'?receiverNow:'laptop',orders:before.orders,chats:before.chats});
    if(before.since)console.log('Cloud enabled. Do not start the laptop sender.');
    return;
  }
  if(before.issue||before.more||before.result!=='PASS'||Date.now()-before.last_sync>300000)
    throw Error('Stopped: check Shopify sync and Meta probe first');
  const ports=[];
  try {
    ports.push(await holdPort(3110));ports.push(await holdPort(3111));
    checkLocal();
    const settings=read('settings.env');
    const SENDER_PHONE=await sender(settings);
    console.log('1/4 Building private Worker and checking local handoff...');
    cli('deploy --dry-run --config wrangler.live.jsonc',{step:'private Worker build'});
    if(!existsSync(lock))writeFileSync(lock,'Cloud cutover started. Do not run local sender.\n',{flag:'wx'});
    const snap=snapshot();
    if(snap.sql){
      const dir=mkdtempSync(join(tmpdir(),'nx-final-')), file=join(dir,'history.sql');
      try{
        writeFileSync(file,snap.sql,{flag:'wx',mode:0o600});
        cli('d1 execute nasalux-3937-cloud --remote --yes --file="%NX_HISTORY%"',
          {env:{NX_HISTORY:file},step:'final history sync',private:true});
      } finally {try{unlinkSync(file);}finally{rmdirSync(dir);}}
    }
    const imported=sql(stateQuery);
    if(imported.since||imported.orders<snap.orders||imported.chats<snap.messages)throw Error('Stopped: check D1 history');
    const NX_RELEASE=randomUUID().replaceAll('-','');
    sql('CREATE TABLE IF NOT EXISTS nx_rollout(id INTEGER PRIMARY KEY,release TEXT,ready TEXT,checked INTEGER)');
    sql("INSERT OR REPLACE INTO nx_rollout VALUES(1,'"+NX_RELEASE+"','WAITING',0)");
    console.log('2/4 Staging cloud code. No customer sending yet. Waiting for Shopify + 3937...');
    cli('deploy --config wrangler.live.jsonc',{step:'staged Worker deployment'});
    cli('secret bulk --config wrangler.live.jsonc',{step:'sender exclusions',private:true,
      input:JSON.stringify({SENDER_PHONE,EXCLUDED_PHONE:settings.STAGING_PHONE,NX_RELEASE})+'\n'});
    let ready=false;
    for(let n=0;n<12;n++){
      await sleep(15000);
      const check=sql(rolloutQuery);
      if(check.release!==NX_RELEASE)throw Error('Stopped: another deployment is in progress');
      if(check.ready==='PASS'){ready=true;break;}
      if(check.ready!=='WAITING')throw Error('Stopped: sender recheck failed');
    }
    if(!ready)throw Error('Stopped: rollout verification pending. No cloud sends enabled.');
    console.log('3/4 Transferring only the WhatsApp consumer. Webhook URL unchanged.');
    await moveReceiver(api);
    for(let n=0;n<3;n++){
      sql(activateSQL);
      const row=sql(stateQuery);
      if(row.since){
        console.log('4/4 Cloud enabled for new eligible COD orders from '+new Date(row.since).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})+' IST.');
        for(let i=0;i<8;i++){
          await sleep(15000);
          const liveRow=sql(stateQuery);
          if(liveRow.since===row.since&&liveRow.last_sync>=row.since&&!liveRow.issue&&!liveRow.more&&await receiver(api)==='cloud'){
            console.log('PASS - CLOUD LIVE. Keep local 3937 OFF.');return;
          }
        }
        console.log('Cloud enabled. Verify with node setup-shadow.mjs --live-status');return;
      }
      await sleep(3000);
    }
    throw Error('Stopped: queue transferred but activation needs review. Keep laptop sender off.');
  } finally {for(const server of ports)server.close();}
}
