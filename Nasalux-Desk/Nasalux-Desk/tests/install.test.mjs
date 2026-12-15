import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {createHash,randomBytes,createHmac} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {sample} from './sample.mjs';
import {handle} from '../worker.mjs';

test('Installer targets only the desk and verifies both logins without sending',async t=>{
 const f=await sample();t.after(()=>f.db.close());
 const root=new URL('../',import.meta.url);
 const base='https://nasalux-desk-3937.example.workers.dev';
 const cli=[],logs=[];let saved;
 const context={readFileSync:(name,encoding)=>name.endsWith('settings.env')?'META_ACCESS_TOKEN=mockCredential\nMETA_API_VERSION=v25.0\nMETA_APP_SECRET=mockSecret\nSTAGING_PHONE=+919000000701':readFileSync(new URL(name,root),encoding),
 readdirSync:name=>readdirSync(new URL(name,root)),fileURLToPath:u=>u.pathname,
 existsSync:name=>name.endsWith('settings.env'),writeFileSync:(file,val)=>{assert.equal(file,'Dashboard-URL.txt');saved=val.trim()},
 parseEnv,createHash,createHmac,randomBytes,URL,AbortSignal,delay:async()=>{},
 console:{log:(...a)=>logs.push(a.join(' ')),error:(...a)=>logs.push(a.join(' '))},
 process:{env:{},argv:['node','setup.mjs'],platform:'win32',chdir(){}},
 spawnSync(cmd,args,opts){
  const command=args.at(-1);cli.push(command);
  assert.ok(!command.includes('mockCredential'));
  if(command.endsWith('secret bulk'))Object.assign(f.env,JSON.parse(opts.input));
  if(command.includes('CREATE TABLE'))f.db.exec(command.split('--command="')[1].slice(0,-1));
  const stdout=command.includes('SELECT since')?JSON.stringify([{results:[{since:1}]}]):command.endsWith(' deploy')?'Deployed\n '+base:'';
  return {status:0,stdout};
 },
 fetch:async(url,init)=>{
  if(url.startsWith('https://graph.facebook.com/')){
    assert.ok(!init.method||init.method==='GET');
    return Response.json({id:'1543368302191108',display_phone_number:'+919000003937',status:'CONNECTED',platform_type:'CLOUD_API'});
  }
  assert.equal(new URL(url).origin,base);
  if(url===base+'/')return new Response(readFileSync(new URL('web/index.html',root)));
  return handle(new Request(url,init),f.env,f.now,f.transport);
 }};
 const source=readFileSync(new URL('setup.mjs',root),'utf8').replace(/^import .*?;$/gm,'').replaceAll('import.meta.url',JSON.stringify(root.href));
 await runInNewContext(source,context);
 assert.equal(context.process.exitCode,undefined);
 assert.equal(saved,base);assert.equal(f.calls.length,0);
 assert.ok(logs.at(-1).startsWith('PASS - DASHBOARD LIVE'));
 assert.equal(f.db.prepare('SELECT count(*) AS n FROM nx_panel_sessions').get().n,0);
 assert.equal(cli.filter(c=>c.endsWith(' deploy')).length,1);
});
