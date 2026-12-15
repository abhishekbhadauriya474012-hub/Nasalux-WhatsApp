import assert from 'node:assert/strict';
import test from 'node:test';
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {checkSender,probe,SENDER_ID} from './meta-probe.mjs';

const config={MODE:'shadow',META_ACCESS_TOKEN:'dummy-access',META_APP_SECRET:'dummy-secret',
  META_API_VERSION:'v25.0',NX_PROBE:'a'.repeat(32)};
const sender={id:SENDER_ID,display_phone_number:'+91 000000 3937',status:'CONNECTED',platform_type:'CLOUD_API'};
function fixture(t){
  const db=new DatabaseSync(':memory:');
  for(const name of ['schema','probe','probe']) db.exec(readFileSync(new URL('./'+name+'.sql',import.meta.url),'utf8'));
  t.after(()=>db.close());
  const prepare=(sql,params=[])=>({bind:(...a)=>prepare(sql,a),
    run:()=>({meta:db.prepare(sql).run(...params)}),first:()=>db.prepare(sql).get(...params)});
  return {db,env:{...config,DB:{prepare}}};
}

test('One private GET per ticket with proof and no message payload',async t=>{
  const {db,env}=fixture(t);const calls=[];
  const fake=async (url,init)=>{calls.push({url:new URL(url),init});return Response.json(sender);};
  await Promise.all([probe(env,1000,fake),probe(env,1000,fake)]);
  await probe(env,200000,fake);
  assert.equal(calls.length,1);
  const {url,init}=calls[0];
  assert.equal(url.origin,'https://graph.facebook.com');
  assert.equal(url.pathname,'/v25.0/1543368302191108');
  assert.equal(url.searchParams.get('appsecret_proof'),createHmac('sha256',env.META_APP_SECRET).update(env.META_ACCESS_TOKEN).digest('hex'));
  assert.equal(init.method,'GET');assert.equal(init.body,undefined);assert.equal(init.redirect,'manual');
  assert.equal(init.headers.Authorization,'Bearer dummy-access');
  assert.equal(db.prepare('SELECT result FROM nx_meta_probe').get().result,'PASS');
  assert.equal(db.prepare('SELECT since FROM control').get().since,0);
  assert.equal(db.prepare('SELECT count(*) n FROM chats').get().n,0);
});

test('No probe outside shadow, without ticket, or after cutover',async t=>{
  const {env,db}=fixture(t);
  let calls=0;
  const fake=async()=>{calls++;return Response.json(sender);};
  for(const opt of [{MODE:'live'},{NX_PROBE:null}])assert.equal(await probe({...env,...opt},5000,fake),'disabled');
  db.exec('UPDATE control SET since=200');
  assert.equal(await probe(env,5000,fake),'skipped');
  assert.equal(calls,0);
});

test('Never trusts a different sender, follows redirects or stores raw provider errors',async()=>{
  for(const [reply,result] of [
    [Response.json({...sender,id:'456'}),'SENDER_MISMATCH'],
    [Response.json({...sender,display_phone_number:'0000000000'}),'SENDER_MISMATCH'],
    [Response.json({...sender,status:'DISCONNECTED'}),'NOT_CONNECTED'],
    [Response.redirect('https://invalid.example',302),'REDIRECT_BLOCKED'],
    [Response.json({error:{code:190,message:'sensitive text'}},{status:401}),'HTTP_401_META_190']
  ])assert.equal(await checkSender(config,async()=>reply),result);
  assert.equal(await checkSender(config,async()=>{throw Error('do not log');}),'META_NETWORK');
});
