import {spawnSync} from 'node:child_process';
import {readFileSync,readdirSync,existsSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {parseEnv} from 'node:util';
import {randomBytes,createHash,createHmac} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
process.chdir(fileURLToPath(new URL('.',import.meta.url)));
const cfg=JSON.parse(readFileSync('wrangler.jsonc','utf8'));
const args=process.argv.slice(2),mode=args[0]||'install';
const key=()=>randomBytes(24).toString('base64url');
const hash=k=>createHash('sha256').update(k).digest('hex');
const project='D:/AI-Projects/Nasalux-WhatsApp';
function cli(step,cmd,secret){
  const opts={encoding:'utf8',windowsVerbatimArguments:true,timeout:180000,
    env:{...process.env,CLOUDFLARE_ACCOUNT_ID:cfg.account_id,NO_COLOR:'1',WRANGLER_SEND_METRICS:'false'},
    input:secret?JSON.stringify(secret)+'\n':undefined,stdio:[secret?'pipe':'ignore','pipe','pipe']};
  const out=spawnSync(process.env.ComSpec||'cmd.exe',['/d','/c','npx.cmd --yes wrangler@4.173.1 '+cmd],opts);
  if(out.status!==0){
    const detail=String(out.stderr||'')+' '+String(out.stdout||'');
    if(mode==='--password-login' && /failed to fetch auth token|invalid_grant|CLOUDFLARE_API_TOKEN|authentication error|wrangler login|expired (?:access |refresh )?token|code: 10000/i.test(detail)){
      throw Error('Check Cloudflare login');
    }
    if(!secret && mode==='--password-login'){
      const code=detail.match(/(?:code: |D1_ERROR: |HTTP )([0-9]{3,7})/i);
      if(code)console.error('Cloudflare code '+code[1]);
      if(/fetch failed|ETIMEDOUT|ENOTFOUND|ECONNRESET/i.test(detail))console.error('Network error connecting to Cloudflare.');
    }
    throw Error('Check '+step);
  }
  return out.stdout;
}
async function verify(base,role,k){
  for(let i=0;i<6;i++){
    try{
      const init={redirect:'error',signal:AbortSignal.timeout(12000),headers:{'X-Nasalux':'desk'}};
      const html=await fetch(base+'/',init);
      if(!html.ok||!(await html.text()).includes('Sign in to Nasalux'))throw Error();
      if((await fetch(base+'/api/orders',init)).status!==401)throw Error();
      const r=await fetch(base+'/api/key-check',{...init,method:'POST',
        headers:{...init.headers,Origin:base,'Content-Type':'application/json'},body:JSON.stringify({role,key:k})});
      const check=await r.json();
      if(r.ok&&check.ready&&check.role===role)return true;
    }catch{}
    await delay(3500);
  }
  return false;
}
async function main(){
  if(cfg.name!=='nasalux-desk-3937'||cfg.account_id!=='9eb7e253cb7bd6291dbd35d1fc91cec3'||cfg.main!=='worker.mjs'||cfg.triggers||cfg.queues||
     cfg.routes||cfg.route||cfg.d1_databases?.[0]?.database_id!=='83cba20b-5ad8-4756-b858-c398d362e639'||
     cfg.assets?.directory!=='./web'||cfg.preview_urls!==false||cfg.workers_dev!==true||
     readdirSync('web').sort().join(',')!=='app.js,index.html,layers.svg,mark.svg,style.css')
    throw Error('Check panel configuration and web files');
  if(!['install','--password-login','--update','--rotate-partner','--rotate-owner','--disable-partner','--check'].includes(mode)||args.length>1)
    throw Error('Check command');
  const sql=readFileSync('panel.sql','utf8').replace(/\s+/g,' ').trim();
  if(!sql.split(';').filter(Boolean).every(s=>/^\s*CREATE TABLE IF NOT EXISTS nx_panel_/.test(s))||/["%&|<>]/.test(sql))
    throw Error('Check panel.sql');
  if(mode==='--check'){console.log('PASS - package checked');return;}
  if(process.platform!=='win32')throw Error('Check Windows device');
  if(mode==='--password-login'){
    const base=readFileSync('Dashboard-URL.txt','utf8').trim();
    if(base!=='https://nasalux-desk-3937.abhishekbhadauriyaofficial.workers.dev')throw Error('Check dashboard URL');
    console.log('1/3 Checking dashboard bundle...');
    cli('dashboard build','deploy --dry-run');
    console.log('2/3 Preparing password storage...');
    cli('dashboard database','d1 execute nasalux-3937-cloud --remote --yes --command="'+sql+'"');
    console.log('3/3 Updating only Nasalux Desk. Existing setup keys preserved.');
    cli('dashboard deployment','deploy');
    for(let i=0;i<8;i++){
      try{
        const init={redirect:'error',signal:AbortSignal.timeout(10000),headers:{'X-Nasalux':'desk'}};
        const [html,a,b,orders]=await Promise.all(['/', '/api/access?role=owner','/api/access?role=partner','/api/orders'].map(path=>fetch(base+path,init)));
        if(html.ok&&(await html.text()).includes('firstSetup')&&orders.status===401&&a.ok&&b.ok&&
          (await a.json()).version===1&&(await b.json()).version===1){
          console.log('PASS - PASSWORD LOGIN READY');console.log(base);return;
        }
      }catch{}
      await delay(3000);
    }
    throw Error('Check dashboard after deployment. Refresh the browser.');
  }
  if(mode.startsWith('--rotate-')||mode==='--disable-partner'){
    const k=key(),owner=mode==='--rotate-owner';
    cli('key change','secret bulk',{[owner?'OWNER_HASH':'PARTNER_HASH']:mode==='--disable-partner'?'disabled':hash(k)});
    console.log(mode==='--disable-partner'?'Partner disabled.':(owner?'Owner':'Partner')+' NEW KEY (keep private): '+k);
    return;
  }
  if(mode==='install'&&existsSync('Dashboard-URL.txt')){
    console.log('Already deployed. Keep your current keys. See README.txt for key recovery.');
    console.log(readFileSync('Dashboard-URL.txt','utf8'));return;
  }
  const settingsFile=project+'/data/staging/settings.env';
  if(!existsSync(settingsFile))throw Error('Check Windows project settings path');
  const settings=parseEnv(readFileSync(settingsFile,'utf8'));
  const {META_ACCESS_TOKEN,META_API_VERSION,STAGING_PHONE}=settings;
  if(!META_ACCESS_TOKEN||!settings.META_APP_SECRET||!/^v\d+\.\d+$/.test(META_API_VERSION)||!/^\+\d{8,15}$/.test(STAGING_PHONE))
    throw Error('Check local 3937 settings');
  console.log('1/4 Checking sender and dashboard build. No messages will be sent.');
  const sender=await fetch('https://graph.facebook.com/'+META_API_VERSION+'/1543368302191108?fields=display_phone_number,status,platform_type&appsecret_proof='+
    createHmac('sha256',settings.META_APP_SECRET).update(META_ACCESS_TOKEN).digest('hex'),
    {headers:{Authorization:'Bearer '+META_ACCESS_TOKEN},redirect:'error',signal:AbortSignal.timeout(15000)});
  const info=await sender.json();
  const SENDER_PHONE='+'+String(info.display_phone_number||'').replace(/\D/g,'');
  if(!sender.ok||info.id!=='1543368302191108'||!/^\+\d{6,11}3937$/.test(SENDER_PHONE)||info.status!=='CONNECTED'||info.platform_type!=='CLOUD_API')
    throw Error('Check 3937 sender');
  cli('dashboard build','deploy --dry-run');
  const check=cli('Wrangler login and existing D1','d1 execute nasalux-3937-cloud --remote --json --command="SELECT since FROM control WHERE id=1"');
  if(!JSON.parse(check)[0]?.results?.[0]?.since)throw Error('Check D1 automation database');
  console.log('2/4 Adding dashboard tables only...');
  cli('panel tables','d1 execute nasalux-3937-cloud --remote --yes --command="'+sql+'"');
  console.log('3/4 Deploying Nasalux Desk separately...');
  const result=cli('panel deployment','deploy');
  const base=result.match(/https:\/\/nasalux-desk-3937\.[a-z0-9-]+\.workers\.dev\b/i)?.[0];
  if(!base)throw Error('Check workers.dev URL in Cloudflare');
  const secrets={META_ACCESS_TOKEN,META_API_VERSION,EXCLUDED_PHONE:STAGING_PHONE,SENDER_PHONE};
  const owner=key(),partner=key();
  if(mode==='install')Object.assign(secrets,{OWNER_HASH:hash(owner),PARTNER_HASH:hash(partner)});
  cli('encrypted panel settings','secret bulk',secrets);
  console.log('Dashboard URL: '+base);
  if(mode==='install'){
    console.log('PRIVATE - save keys separately. Do NOT share screenshots or paste keys in chat.');
    console.log('Owner key:   '+owner+'\nPartner key: '+partner);
    writeFileSync('Dashboard-URL.txt',base+'\r\n',{flag:'wx'});
    console.log('4/4 Checking both accounts. No WhatsApp messages will be sent.');
    if(!await verify(base,'owner',owner)||!await verify(base,'partner',partner))throw Error('Check dashboard login. Keep the keys above. Do not repeat install.');
    console.log('PASS - DASHBOARD LIVE. Both setup keys checked.');
  }else console.log('UPDATE DEPLOYED - keys unchanged.');
}
main().catch(e=>{console.error('STOP - '+(e.message?.startsWith('Check ')?e.message:'Check deployment connection.'));process.exitCode=e.message==='Check Cloudflare login'?12:1;});
