import {spawnSync} from 'node:child_process';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {ACCOUNT,WORKER,QID} from './handoff.mjs';
const cloud=new URL('.',import.meta.url);
const desk=new URL('../../Nasalux-Desk/Nasalux-Desk/',cloud);
const url='https://nasalux-desk-3937.abhishekbhadauriyaofficial.workers.dev';
const read=(base,name)=>readFileSync(new URL(name,base),'utf8');
const cfg=' --config wrangler.live.jsonc';
const db='nasalux-3937-cloud';
const schema=read(cloud,'desk.sql').replace(/\s+/g,' ').trim();
function check(condition,message){
 if(!condition)throw Error('Check '+message);
}
function cli(base,cmd){
 const result=spawnSync(process.env.ComSpec||'cmd.exe',['/d','/c','npx.cmd --yes wrangler@4.173.1 '+cmd],{
  cwd:fileURLToPath(base),windowsVerbatimArguments:true,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:180000,
  env:{...process.env,CLOUDFLARE_ACCOUNT_ID:ACCOUNT,WRANGLER_SEND_METRICS:'false',NO_COLOR:'1'}
 });
 const detail=String(result.stderr)+' '+String(result.stdout);
 if(result.status!==0){
  if(/failed to fetch auth token|invalid_grant|CLOUDFLARE_API_TOKEN|authentication error|wrangler login|expired (?:access |refresh )?token|code: 10000/i.test(detail))
    throw Error('Check Cloudflare login');
  const code=detail.match(/(?:code: |HTTP )([0-9]{3,7})/i);
  if(code)console.error('Cloudflare code '+code[1]);
  if(/fetch failed|ETIMEDOUT|ENOTFOUND|ECONNRESET/i.test(detail))console.error('Network error connecting to Cloudflare.');
  throw Error('Check '+(cmd.startsWith('queues')?'Queues read access for this Cloudflare login':cmd.startsWith('d1')?'D1 access and schema':base===cloud?'automation build or deployment':'desk build or deployment'));
 }
 return result.stdout;
}
function sql(query){
 check(!/["%&|\r\n]/.test(query)&&query.length<6500,'SQL input');
 const raw=cli(cloud,'d1 execute '+db+cfg+' --remote --yes --json --command="'+query+'"');
 const start=raw.search(/\[\s*\{\s*"(results|success|meta)"/);
 check(start!==-1,'D1 returned no JSON results');
 let out;
 try{out=JSON.parse(raw.slice(start,raw.lastIndexOf(']')+1));}
 catch{throw Error('Check D1 response format');}
 check(Array.isArray(out)&&out.length>0&&out.every(r=>r.success!==false),'D1 operation');
 return out.at(-1).results?.[0];
}
const status="SELECT a.enabled,a.seen,a.revision,c.since,c.last_sync,c.issue AS sync_issue,h.synced,h.issue,h.cursor IS NOT NULL AS importing,(SELECT COUNT(*) FROM nx_desk_orders) AS orders FROM control c JOIN nx_automation a ON a.id=c.id JOIN nx_history_progress h ON h.id=c.id WHERE c.id=1";
function verifyQueue(){
 const log=cli(cloud,'queues info nasalux-wa-3937'+cfg).replace(/\x1b\[[0-9;]*m/g,'');
 check(log.includes('Queue ID: '+QID),'3937 queue identity');
 const count=log.match(/Number of Consumers:\s*(\d+)/)?.[1];
 const active=log.match(/^\s*Consumers:\s*([^\r\n]+)/m)?.[1]?.trim();
 check(count==='1'&&active==='worker:'+WORKER,'3937 queue. Expected one cloud Worker. Found '+
   (count??'unknown')+' consumer(s), '+(active?.includes('HTTP Pull')?'laptop':active?.startsWith('worker:')?'different Worker':'unknown type'));
 console.log('Queue OK - 3937 cloud receiver');
}
async function verifyDesk(){
 for(let i=0;i<6;i++){
  try{
   const get=p=>fetch(url+p,{redirect:'error',signal:AbortSignal.timeout(8000),headers:{'X-Nasalux':'desk','Cache-Control':'no-cache'}});
   const [html,js,privateRoute]=await Promise.all([get('/'),get('/app.js'),get('/api/orders?quick=1')]);
   if(html.ok&&js.ok&&privateRoute.status===401&&(await html.text()).includes('id="automation"')&&(await js.text()).includes('drawSwitch'))return;
  }catch{}
  await sleep(3000);
 }
 throw Error('Check public desk rollout');
}
async function run(){
 const c=JSON.parse(read(cloud,'wrangler.live.jsonc')),p=JSON.parse(read(desk,'wrangler.jsonc'));
 check([c,p].every(x=>x.account_id===ACCOUNT&&x.d1_databases?.length===1&&x.d1_databases[0].database_name===db&&
   x.d1_databases[0].database_id==='83cba20b-5ad8-4756-b858-c398d362e639'&&!x.routes&&!x.route&&!x.queues&&x.preview_urls===false),'Cloudflare configuration');
 check(c.name===WORKER&&c.main==='live.mjs'&&c.vars.MODE==='live'&&c.vars.NX_CUTOVER==='3937'&&
   c.workers_dev===false&&c.triggers.crons.join()==='* * * * *','private Worker');
 check(p.name==='nasalux-desk-3937'&&p.main==='worker.mjs'&&p.assets.directory==='./web'&&p.workers_dev===true&&!p.triggers&&
  readdirSync(new URL('web/',desk)).sort().join()==='app.js,index.html,layers.svg,mark.svg,style.css','desk files');
 check(schema.split(';').filter(Boolean).every(s=>/^\s*(CREATE (TABLE|INDEX|VIEW) IF NOT EXISTS nx_|INSERT OR IGNORE INTO nx_)/.test(s)),'additive migration');
 if(process.argv[2]==='--check'){console.log('PASS - local files checked');return;}
 check(!process.argv[2]&&process.platform==='win32','launch command');
 console.log('1/5 Checking builds and Cloudflare login (v2)...');
 cli(cloud,'deploy --dry-run'+cfg);cli(desk,'deploy --dry-run');
 const first=sql('SELECT since FROM control WHERE id=1');
 check(first?.since>0,'cloud activation. This updater cannot start a paused deployment.');
 console.log('D1 OK - Checking the 3937 queue with Wrangler...');
 verifyQueue();
 console.log('2/5 Preparing Shopify history. Existing messages and login details stay in place.');
 sql(schema);
 const before=sql(status);
 check(before?.since===first.since,'current automation state');
 console.log('3/5 Updating the private Worker and checking the WhatsApp queue...');
 cli(cloud,'deploy'+cfg);
 verifyQueue();
 console.log('4/5 Waiting for the next scheduled check. This can take up to two minutes.');
 let after;
 for(let attempt=0;attempt<10;attempt++){
  after=sql(status);
  if(after?.seen>before.seen&&after.last_sync>before.last_sync&&(after.synced||after.importing||after.issue))break;
  await sleep(9000);
 }
 check(after?.seen>before.seen&&after.since===first.since,'scheduled automation Worker');
 check(after.revision!==before.revision||after.enabled===before.enabled,'automation state');
 console.log('5/5 Deploying the dashboard and checking sign-in protection...');
 cli(desk,'deploy');
 await verifyDesk();
 after=sql(status);
 console.log('Orders shown: '+after.orders+' | Live '+(after.enabled?'ON':'OFF'));
 if(after.issue||after.sync_issue){
   const code=String(after.issue||after.sync_issue);
   if(/^[A-Z0-9_]{1,60}$/.test(code))console.error('Sync code '+code);
   throw Error('Check Shopify sync. Dashboard updated.');
 }
 check(after.last_sync>before.last_sync&&(after.synced||after.importing),'Shopify refresh. Dashboard updated.');
 console.log('PASS - Press Ctrl+F5 in Nasalux Desk.'+(after.importing?' History import continues in the cloud.':''));
}
run().catch(e=>{
 const message=String(e.message);
 console.error('STOP - '+(message.startsWith('Check ')?message:'Check deployment connection ('+(e.code||e.name||'unknown')+').'));
 process.exitCode=message==='Check Cloudflare login'?12:1;
});
