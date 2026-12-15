import {spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdtempSync,unlinkSync,rmdirSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {parseEnv} from 'node:util';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {snapshot} from './snapshot.mjs';
import {loadCredentials} from '../../src/integrations/shopifyVault.ts';

process.chdir(fileURLToPath(new URL('.',import.meta.url)));
const config=JSON.parse(readFileSync('wrangler.jsonc','utf8'));
const name='nasalux-3937-cloud';
if(config.name!==name || config.vars.MODE!=='shadow'||config.workers_dev!==false||
   config.queues || config.routes || config.route || config.main!=='worker.mjs'||config.preview_urls!==false||
   config.account_id!=='9eb7e253cb7bd6291dbd35d1fc91cec3'||
   config.d1_databases?.[0]?.database_id!=='83cba20b-5ad8-4756-b858-c398d362e639')
  throw Error('Refusing to deploy outside the isolated shadow environment');

function wrangler(command,options={}) {
  // Only fixed commands. Customer data and secret values are never command-line arguments.
  const run=spawnSync(process.env.ComSpec||'cmd.exe',['/d','/c','npx.cmd --yes wrangler@4.173.1 '+command],{
    windowsVerbatimArguments:true, encoding:'utf8',timeout:180000,
    input:options.input,stdio:[options.input?'pipe':'ignore','pipe','pipe'],
    env:{...process.env,NO_COLOR:'1',WRANGLER_SEND_METRICS:'false',
        CLOUDFLARE_ACCOUNT_ID:config.account_id,...options.env}
  });
  if(run.status!==0) {
    if(!options.private) console.error((run.stderr||run.stdout||'Command failed').slice(-800));
    throw Error('Check '+options.step+' in this Windows login.');
  }
  return run.stdout;
}
function status(){
  const text=wrangler('d1 execute nasalux-3937-cloud --remote --json --command="SELECT since,issue,last_tick,last_sync,page IS NOT NULL AS more,(SELECT count(*) FROM purchases) AS orders,(SELECT count(*) FROM chats) AS chats FROM control WHERE id=1"',{step:'D1 access'});
  const state=JSON.parse(text)[0]?.results?.[0];
  if(!state||state.since!==0) throw Error('Stopped: D1 missing or already active');
  return state;
}

function probeStatus(){
  const response=wrangler('d1 execute nasalux-3937-cloud --remote --json --command="SELECT p.ticket,p.result,p.checked,c.last_sync,c.since,c.issue FROM control c LEFT JOIN nx_meta_probe p ON p.id=c.id WHERE c.id=1"',{step:'Meta check status'});
  const row=JSON.parse(response)[0]?.results?.[0];
  if(!row||row.since!==0)throw Error('Stopped: cloud is no longer in shadow mode');
  return row;
}

async function prepareMeta(){
  console.log('1/3 Checking Shopify cloud sync and private mode...');
  const before=status();
  if(!before.last_sync||Date.now()-before.last_sync>300000||before.issue||before.more)
    throw Error('Stopped: Shopify sync is not current. Run node setup-shadow.mjs --status');
  const {META_ACCESS_TOKEN,META_APP_SECRET,META_API_VERSION}=parseEnv(readFileSync('../../data/staging/settings.env','utf8'));
  if(!META_ACCESS_TOKEN?.trim()||!META_APP_SECRET?.trim()||!/^v\d+\.\d+$/.test(META_API_VERSION))
    throw Error('Stopped: missing local Meta credentials');
  const NX_PROBE=randomUUID().replaceAll('-','');
  console.log('2/3 Deploying read-only 3937 check. No message sends or queue changes.');
  wrangler('d1 execute nasalux-3937-cloud --remote --yes --file=probe.sql',{step:'probe schema'});
  wrangler('deploy --config wrangler.jsonc',{step:'Worker deployment'});
  wrangler('secret bulk --config wrangler.jsonc',{step:'Meta secrets',private:true,
    input:JSON.stringify({META_ACCESS_TOKEN,META_APP_SECRET,META_API_VERSION,NX_PROBE})+'\n'});
  console.log('3/3 Waiting for Cloudflare to verify the sender. Cloud sending OFF.');
  for(let i=0;i<9;i++){
    await sleep(15000);
    const row=probeStatus();
    if(row.ticket!==NX_PROBE||!row.result||row.result==='CHECKING')continue;
    if(row.result!=='PASS')throw Error('Check Meta sender: '+row.result);
    if(row.issue||row.last_sync<=before.last_sync)continue;
    console.log('PASS - 3937 connected, Shopify synced. Cloud sending OFF.');
    return;
  }
  console.log('PENDING - run node setup-shadow.mjs --meta-status later. Do not repeat deployment.');
}

async function setup(){
  if(process.argv[2]==='--activate-cloud'||process.argv[2]==='--live-status'){
    const {cutover}=await import('./cutover.mjs');
    return cutover(wrangler,process.argv[2]==='--live-status');
  }
  if(process.argv[2]==='--check-meta'){
    if(existsSync('../../data/staging/nasalux-3937/cloud-owner.lock'))throw Error('Stopped: cloud cutover in progress');
    return prepareMeta();
  }
  if(process.argv[2]==='--meta-status'){
    const {result,checked,last_sync,issue}=probeStatus();
    console.log({result:result||'PENDING',checked,last_sync,issue,cloudSending:false});return;
  }
  if(process.argv[2]==='--status'){
    console.log(status());return;
  }
  if(process.argv.length>2)throw Error('Stopped: unknown command. No deployment made.');
  if(existsSync('../../data/staging/nasalux-3937/cloud-owner.lock'))throw Error('Stopped: cloud cutover in progress');
  console.log('1/4 Checking read-only snapshot and Windows Shopify vault...');
  const snap=snapshot();
  const {clientId,clientSecret}=await loadCredentials();
  if(!clientId||!clientSecret) throw Error('Shopify not configured');
  const before=status();
  console.log('2/4 Copying '+snap.orders+' Shopify orders and '+snap.messages+' linked messages to private D1...');
  if(snap.sql){
    const dir=mkdtempSync(join(tmpdir(),'nx-shadow-'));
    const file=join(dir,'history.sql');
    try {
      writeFileSync(file,snap.sql,{flag:'wx',mode:0o600});
      wrangler('d1 execute nasalux-3937-cloud --remote --yes --file="%NX_HISTORY%"',{
        env:{NX_HISTORY:file},step:'history import',private:true
      });
    } finally {
      try {unlinkSync(file);}finally{rmdirSync(dir);}
    }
  }
  console.log('3/4 Deploying private scheduled Worker. No messages or queue access...');
  wrangler('deploy --config wrangler.jsonc',{step:'Worker build/deploy'});
  wrangler('secret bulk --config wrangler.jsonc',{step:'Worker Secrets',private:true,
    input:JSON.stringify({SHOPIFY_CLIENT_ID:clientId,SHOPIFY_CLIENT_SECRET:clientSecret,IMPORT_FROM:String(snap.from)})+'\n'});
  console.log('4/4 Waiting for first Shopify sync. Leave the 3937 server running.');
  for(let i=0;i<10;i++){
    await sleep(15000);
    const s=status();
    if(s.last_sync>before.last_sync && !s.issue && s.orders>=snap.orders && s.chats>=snap.messages){
      console.log('PASS - Cloud shadow sync. Orders:',s.orders,'Chats:',s.chats,'Cloud sending OFF');return;
    }
    if(s.issue && s.issue!=='WAITING_FOR_SHOPIFY') console.log('Sync:',s.issue);
  }
  console.log('PENDING - check later with node setup-shadow.mjs --status');
  console.log(status());
}
setup().catch(error=>{
  const reason=error.message;
  console.error('STOP -',/^(Check |Stopped:|WINDOWS_VAULT|Oversized snapshot row)/.test(reason)?reason:'Could not verify this step.');
  if(process.argv[2]==='--activate-cloud')console.error('Keep the local 3937 server OFF. Check with node setup-shadow.mjs --live-status');
  process.exitCode=1;
});
