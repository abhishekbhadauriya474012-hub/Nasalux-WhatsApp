import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker,{sync} from './worker.mjs';
import {SHOP_DOMAIN} from '../../src/integrations/shopifyClient.ts';

function mock(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  function prepare(sql,args=[]){
    const st=db.prepare(sql);
    return {bind:(...a)=>prepare(sql,a),first:()=>st.get(...args),run:()=>({meta:st.run(...args)})};
  }
  const env={DB:{prepare,batch:commands=>commands.map(x=>x.run())},MODE:'shadow',IMPORT_FROM:'1000'};
  const item={id:'gid://shopify/Order/7',created:1100,updated:1250,amount:'499',name:'#7',cod:true,
    financial:'PENDING',fulfillment:'UNFULFILLED',currency:'INR',test:false,cancelled:false};
  const client={page:async()=>({orders:[item],next:null}),codDetails:async()=>({order:item,
    customerName:"O'Neil",phones:['+919000000007'],items:[{title:'Sample',qty:1}],consent:'Yes'})};
  return {db,env,client,item};
}
test('Private mirror fails closed and makes no public data available',async t=>{
  const {db,env}=mock(t);
  assert.equal((await worker.fetch(new Request('https://example.test/'))).status,404);
  assert.equal(await sync(env,2100),'waiting');
  await assert.rejects(sync({...env,MODE:'live'},2200));
  db.exec('UPDATE control SET since=100');
  assert.equal(await sync(env,2300),'busy');
});

test('Worker uses the global fetch receiver for Shopify login and GraphQL',async t=>{
  const {db,env}=mock(t);
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  let calls=0;
  globalThis.fetch=async function(input,init) {
    if(this!==globalThis) throw new TypeError('Illegal invocation');
    assert.equal(new URL(input).hostname,SHOP_DOMAIN);
    assert.equal(init.redirect,'manual');
    calls++;
    if(input.endsWith('/oauth/access_token'))return Response.json({access_token:'fixture',expires_in:3600});
    assert.equal(init.headers['X-Shopify-Access-Token'],'fixture');
    return Response.json({data:{shop:{myshopifyDomain:SHOP_DOMAIN},
      currentAppInstallation:{accessScopes:[{handle:'read_orders'}]},
      orders:{nodes:[],pageInfo:{hasNextPage:false,endCursor:null}}}});
  };
  const cfg={...env,SHOPIFY_CLIENT_ID:'fixture-shopify-client',SHOPIFY_CLIENT_SECRET:'fixture-shopify-secret'};
  assert.equal(await sync(cfg,3100),'ok');
  assert.equal(calls,2);
  assert.equal(db.prepare('SELECT last_sync FROM control').get().last_sync,3100);
});

test('Shadow rejects redirects without forwarding Shopify credentials or marking a sync successful', async t=>{
  const {db,env}=mock(t);
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  for(const stage of ['LOGIN','GRAPHQL']){
    let calls=0;
    globalThis.fetch=async (url,init)=>{
      calls++;
      assert.equal(new URL(url).hostname,SHOP_DOMAIN);
      if (init.redirect!=='manual') throw new TypeError('Unsupported redirect mode');
      if(stage==='GRAPHQL' && url.endsWith('/oauth/access_token'))
        return Response.json({access_token:'fixture',expires_in:3600});
      return Response.redirect('https://example.invalid/never-follow',307);
    };
    await assert.rejects(sync({...env,SHOPIFY_CLIENT_ID:'fixture-shopify-client-'+stage,
      SHOPIFY_CLIENT_SECRET:'fixture-shopify-secret'},4000));
    const status=db.prepare('SELECT * FROM control').get();
    assert.equal(status.issue,stage==='LOGIN'?'LOGIN_HTTP_307':'ORDERS_HTTP_307');
    assert.equal(status.last_sync,0);
    assert.equal(calls,stage==='LOGIN'?1:2);
  }
});
test('Replays, hold, release and cancellation never enroll or send',async t=>{
  const {db,env,client,item}=mock(t);
  const pick=()=>db.prepare('SELECT * FROM purchases').get();
  await sync(env,2400,client);await sync(env,2500,client);
  assert.equal(db.prepare('SELECT count(*) n FROM purchases').get().n,1);
  assert.equal(pick().state,'AUTOMATION_OFF');
  assert.equal(pick().customer,"O'Neil");
  item.fulfillment='ON_HOLD';item.updated++;
  await sync(env,2600,client);assert.equal(pick().state,'ON_HOLD');
  item.fulfillment='UNFULFILLED';item.updated++;
  await sync(env,2700,client);
  db.exec("UPDATE purchases SET state='CONFIRMED'");
  item.updated++;await sync(env,2800,client);assert.equal(pick().state,'CONFIRMED');
  item.cancelled=true;item.updated++;await sync(env,2900,client);
  assert.equal(pick().state,'CANCELLED');
  assert.equal(pick().attempts,0);assert.equal(pick().due,null);
  assert.equal(db.prepare('SELECT count(*) n FROM chats').get().n,0);
});
test('Incomplete pages preserve checkpoint and opt-outs',async t=>{
  const {db,env,client,item}=mock(t);
  db.exec("INSERT INTO optouts VALUES('+919000000007')");
  client.page=async()=>({orders:[item],next:'token'});
  await sync(env,3000,client);
  assert.equal(db.prepare('SELECT state FROM purchases').get().state,'OPTED_OUT');
  await assert.rejects(sync(env,3100,client));
  const st=db.prepare('SELECT * FROM control').get();
  assert.equal(st.last_sync,0);assert.equal(st.page,'token');assert.equal(st.lease,0);
  client.page=async(_q,cursor)=>{assert.equal(cursor,'token');return {orders:[],next:null};};
  await sync(env,3300,client);
  assert.equal(db.prepare('SELECT last_sync FROM control').get().last_sync,3000);
});
