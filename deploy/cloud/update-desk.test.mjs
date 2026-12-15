import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {runInNewContext} from 'node:vm';
import {fileURLToPath} from 'node:url';
import {ACCOUNT,WORKER,QID} from './handoff.mjs';

test('Desk updater keeps existing mode and auth, waits for automation and verifies private routes',async t=>{
 const root=new URL('.',import.meta.url);
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(readFileSync(new URL('schema.sql',root),'utf8'));
 db.exec('UPDATE control SET since=10,last_sync=100');
 const src=readFileSync(new URL('update-desk.mjs',root),'utf8').replace(/^import .*$/gm,'').replaceAll('import.meta.url',JSON.stringify(new URL('update-desk.mjs',root).href));
 for(const paused of [false,true]){
  if(paused)db.exec('UPDATE nx_automation SET enabled=0,revision=1');
  const calls=[],logs=[];
  const context={ACCOUNT,WORKER,QID,URL,fileURLToPath,readdirSync,readFileSync:(f,...args)=>f.pathname.endsWith('.env')?'':readFileSync(f,...args),
    parseEnv:()=>({}),queueClient:()=>null,receiver:async()=>'cloud',sleep:async()=>{},AbortSignal,
    console:{log:x=>logs.push(x),error:x=>logs.push(x)},process:{env:{},argv:[],platform:'win32'},
    fetch:async url=>url.endsWith('/')?new Response('<button id="automation">'):url.endsWith('app.js')?new Response('drawSwitch'):new Response(null,{status:401}),
    spawnSync(shell,args,opts){
      const cmd=args.at(-1);
      if(cmd.includes('queues info'))return {status:0,stdout:'Queue ID: '+QID+'\nNumber of Consumers: 1\nConsumers: worker:'+WORKER+'\n'};
      if(cmd.includes('d1 execute')){
        const sql=cmd.match(/--command="(.+)"$/)[1];
        if(!sql.startsWith('SELECT'))db.exec(sql);
        const results=sql.startsWith('SELECT')?db.prepare(sql).all():[];
        return {status:0,stdout:'wrangler log\n'+JSON.stringify([{success:true,results}])};
      }
      calls.push(cmd);
      if(cmd.endsWith('deploy --config wrangler.live.jsonc'))db.exec('UPDATE nx_automation SET seen=seen+1; UPDATE control SET last_sync=last_sync+1; UPDATE nx_history_progress SET synced=100');
      return {status:0,stdout:''};
    }};
  await runInNewContext(src,context);
  assert.equal(logs.at(-1).startsWith('PASS'),true,logs.join('\n'));
  assert.equal(db.prepare('SELECT enabled FROM nx_automation').get().enabled,paused?0:1);
  assert.deepEqual(calls.map(c=>c.split('4.173.1 ')[1]),['deploy --dry-run --config wrangler.live.jsonc','deploy --dry-run','deploy --config wrangler.live.jsonc','deploy']);
 }
});
