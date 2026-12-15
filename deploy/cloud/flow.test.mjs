import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createHmac} from 'node:crypto';
import {processDue} from './confirmation.mjs';
import {consume,unseal} from './incoming.mjs';
import {sync} from './worker.mjs';
import worker from './live.mjs';
import edge from '../whatsapp-edge/worker.mjs';
import {SENDER_ID} from './meta-probe.mjs';

const gap=7200000, start=Date.parse('2026-12-15T09:00:00Z');
function fixture(t,overrides={}){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  db.prepare('UPDATE control SET since=?').run(start-2000);
  db.exec(readFileSync(new URL('./desk.sql',import.meta.url),'utf8'));
  const prepare=(sql,args=[])=>{
    const st=db.prepare(sql);
    return {bind:(...a)=>prepare(sql,a),first:()=>st.get(...args),all:()=>({results:st.all(...args)}),run:()=>({meta:st.run(...args)})};
  };
  function batch(cmds){
    db.exec('BEGIN');
    try{const res=cmds.map(c=>c.run());db.exec('COMMIT');return res;}
    catch(err){db.exec('ROLLBACK');throw err;}
  }
  const env={DB:{prepare,batch},MODE:'live',NX_CUTOVER:'3937',META_API_VERSION:'v25.0',META_ACCESS_TOKEN:'mock',
    META_APP_SECRET:'test-secret',IMPORT_FROM:String(start-3600000),EXCLUDED_PHONE:'+919999990555',SENDER_PHONE:'+919000003937'};
  const item={id:'gid://shopify/Order/1900',created:start-1000,updated:start-1000,name:'#1900',amount:'499',
    test:false,cancelled:false,cod:true,currency:'INR',financial:'PENDING',fulfillment:'UNFULFILLED',...overrides};
  const d={order:item,phones:['+919100001111'],customerName:'Fixture',consent:'Yes',items:[{title:'Pack',qty:1,priceInr:499}]};
  const reader={page:async()=>({orders:[item],next:null}),codDetails:async()=>d};
  const sends=[];
  const transport=async (url,init)=>{
    assert.equal(url,'https://graph.facebook.com/v25.0/'+SENDER_ID+'/messages');
    assert.equal(init.redirect,'manual');
    sends.push(JSON.parse(init.body));
    return Response.json({messages:[{id:'wamid.'+sends.length}]});
  };
  const pump=async (time=start,tx=transport)=>{
    await sync(env,time,reader,start-2000);
    await processDue(env,reader,time,tx);
  };
  const get=()=>db.prepare('SELECT * FROM purchases').get();
  const button=i=>sends[0].template.components[i+1].parameters[0].payload;
  async function envelope(value){
    const raw=JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[
      {field:'messages',value:{metadata:{phone_number_id:SENDER_ID},...value}}
    ]}]});
    const mac=createHmac('sha256',env.META_APP_SECRET).update(raw).digest('hex');
    let body;
    const r=await edge.fetch(new Request('https://edge.invalid/webhooks/whatsapp',{method:'POST',
      headers:{'x-hub-signature-256':'sha256='+mac},body:raw}),
      {META_APP_SECRET:env.META_APP_SECRET,META_WEBHOOK_VERIFY_TOKEN:'fixture',INCOMING:{send:async x=>{body=x;}}});
    assert.equal(r.status,200);
    return body;
  }
  const reply=async (obj,id='replyA',from='919100001111')=>consume(env,await envelope({messages:[
    {id,from,timestamp:String((start+20000)/1000),...obj}
  ]}),start+21000);
  return {env,db,item,d,reader,pump,get,sends,transport,button,reply,envelope};
}
for(const i of [0,1])test(i?'Need Help → support + one acknowledgement':'Confirm → one receipt and no reminders',async t=>{
  const f=fixture(t);await f.pump();
  const msg={type:'button',button:{payload:f.button(i)}};
  await f.reply(msg);await f.reply(msg);await f.reply(msg,'second-tap');
  await f.pump(start+60000);await f.pump(start+gap*3);
  assert.equal(f.get().state,i?'CUSTOMER_SUPPORT':'CONFIRMED');
  assert.equal(f.get().due,null);assert.equal(f.sends.length,2);
  if(i)assert.match(f.sends[1].text.body,/help request/);
  else assert.equal(f.sends[1].template.name,'nasalux_cod_order_confirmed');
});
test('Only 0h, 2h and 4h, then owner review and late confirmation',async t=>{
  const f=fixture(t);
  for(const [offset,n] of [[0,1],[gap-1,1],[gap,2],[2*gap-1,2],[2*gap,3],[4*gap,3]]){
    await f.pump(start+offset);assert.equal(f.sends.length,n);
  }
  assert.equal(f.get().state,'NEEDS_ACTION');
  await f.reply({type:'button',button:{payload:f.button(0)}});
  assert.equal(f.get().state,'CONFIRMED');
});
test('No retroactive sends, including the boundary, archived orders and disabled modes',async t=>{
  for(const created of [start-5000,start-2000]){
    const f=fixture(t,{created});await f.pump();assert.equal(f.sends.length,0);
  }
  const f=fixture(t);
  await sync(f.env,start,f.reader,start-2000);
  for(const opt of [{MODE:'shadow'},{NX_CUTOVER:''}])await processDue({...f.env,...opt},f.reader,start,f.transport);
  f.db.exec('UPDATE purchases SET history=1');
  await f.pump();assert.equal(f.sends.length,0);
  assert.equal((await worker.fetch()).status,404);
});
test('Wrong sender and token ignored; STOP blocks all reminders and acks',async t=>{
  const f=fixture(t);await f.pump();
  const msg={type:'button',button:{payload:f.button(0)}};
  await f.reply(msg,'wrong','919191919191');
  await f.reply({type:'button',button:{payload:f.button(0)+'x'}},'fake');
  assert.equal(f.get().state,'AWAITING_CONFIRMATION');
  await f.reply({type:'text',text:{body:'stop'}},'stop');await f.reply(msg);
  await f.pump(start+gap);assert.equal(f.sends.length,1);assert.equal(f.get().state,'OPTED_OUT');
});
test('Hold and consent block, release sends once; cancellation suppresses pending reminder',async t=>{
  const f=fixture(t,{fulfillment:'ON_HOLD'});await f.pump();assert.equal(f.sends.length,0);
  f.item.fulfillment='UNFULFILLED';f.d.consent='No';f.item.updated++;await f.pump();
  assert.equal(f.sends.length,0);f.d.consent='Yes';f.item.updated++;await f.pump();
  assert.equal(f.sends.length,1);
  f.item.cancelled=true;f.item.updated++;await f.pump(start+gap);
  assert.equal(f.sends.length,1);assert.equal(f.get().state,'CANCELLED');
});
test('Re-read rejects consent revocation, swapped phone, paid or altered amount',async t=>{
  for(const mutate of [f=>f.d.consent='No',f=>f.d.phones=['+919100002222'],f=>f.item.financial='PAID',f=>f.item.amount='500']){
    const f=fixture(t);await f.pump();mutate(f);
    await f.pump(start+gap);assert.equal(f.sends.length,1);assert.equal(f.get().due,null);
  }
});
test('Simultaneous ticks and uncertain delivery never resend the same attempt',async t=>{
  const f=fixture(t);await sync(f.env,start,f.reader,start-2000);
  let count=0;
  const send=async()=>{count++;throw Error('after transmission');};
  await Promise.all([1,2].map(()=>processDue(f.env,f.reader,start,send)));
  await f.pump(start+gap,send);
  assert.equal(count,1);assert.equal(f.get().state,'NEEDS_ACTION');
});
test('Encrypted edge event validation and delivery order',async t=>{
  const f=fixture(t);await f.pump();
  const status=s=>f.envelope({statuses:[{id:'wamid.1',recipient_id:'919100001111',status:s}]});
  const body=await status('read');
  await assert.rejects(unseal(body,'wrong-key'));
  await assert.rejects(unseal(body.slice(0,-8)+'AAAAAAAA',f.env.META_APP_SECRET));
  await consume(f.env,body);await consume(f.env,await status('sent'));
  assert.equal(f.db.prepare('SELECT status FROM chats').get().status,'READ');
  await assert.rejects(consume({...f.env,MODE:'shadow'},body));
});

import {history} from './history.mjs';
import {ShopifyReader,SHOP_DOMAIN} from '../../src/integrations/shopifyClient.ts';
test('Shopify history pagination, replay, test exclusion and isolation from messaging',async t=>{
 const {env,db,reader,d,pump,sends}=fixture(t);
 const other=(id,overrides={})=>({...d,order:{...d.order,id:'gid://shopify/Order/'+id,name:'#'+id,created:start-100000,...overrides}});
 let pages=0;
 reader.deskPage=async(filter,cursor)=>{
   pages++;
   if(!cursor)return {orders:[other(8),other(9,{cod:false,financial:'PAID'}),other(10,{cancelled:true}),other(1301),other(11,{test:true})],next:'more'};
   assert.equal(cursor,'more');
   if(pages===2)throw Error('network');
   return {orders:[other(8),other(7)],next:null};
 };
 await history(env.DB,reader,start);
 await history(env.DB,reader,start+60000);
 assert.equal(db.prepare('SELECT issue FROM nx_history_progress').get().issue,'LOCAL_ERROR');
 await history(env.DB,reader,start+120000);
 assert.equal(db.prepare('SELECT synced FROM nx_history_progress').get().synced,start);
 assert.equal(db.prepare('SELECT count(*) n FROM nx_history').get().n,4);
 assert.equal(db.prepare('SELECT count(*) n FROM purchases').get().n,0);
 assert.equal(db.prepare("SELECT state FROM nx_history WHERE number='#9'").get().state,'PAID');
 await pump();
 assert.equal(sends.length,1);
 assert.equal(db.prepare('SELECT count(*) n FROM nx_desk_orders').get().n,5);
});
test('Pause even during eligibility verification. Resume skips held backlog and allows future orders',async t=>{
 const {env,db,reader,d,item,pump,sends}=fixture(t);
 reader.codDetails=async()=>{
   db.exec('UPDATE nx_automation SET enabled=0');
   return d;
 };
 await pump();
 assert.equal(sends.length,0);
 db.exec(readFileSync(new URL('./desk.sql',import.meta.url),'utf8'));
 assert.equal(db.prepare('SELECT enabled FROM nx_automation').get().enabled,0);
 reader.codDetails=async()=>d;
 await pump(start+5000);
 db.prepare('UPDATE nx_automation SET enabled=1,online_from=?').run(start+8000);
 await pump(start+10000);
 assert.equal(sends.length,0);
 Object.assign(item,{id:'gid://shopify/Order/1901',name:'#1901',created:start+11000,updated:start+11000});
 let checks=0;
 reader.codDetails=async()=>{if(++checks===2)db.exec('UPDATE nx_automation SET enabled=0');return d;};
 await pump(start+12000);
 assert.equal(checks,2);assert.equal(sends.length,0);
 db.prepare('UPDATE nx_automation SET enabled=1,online_from=?').run(start+13000);
 Object.assign(item,{id:'gid://shopify/Order/1902',name:'#1902',created:start+14000,updated:start+14000});
 await pump(start+15000);
 assert.equal(sends.length,1);
});
test('Desk query reads a page using the same store and validated scope',async()=>{
 const reader=new ShopifyReader(async()=>({clientId:'x'.repeat(32),clientSecret:'y'.repeat(32)}),async(url,init)=>{
   if(url.endsWith('access_token'))return Response.json({access_token:'fake',expires_in:3600});
   const {query,variables}=JSON.parse(init.body);
   assert.match(query,/reverse: true/);assert.equal(variables.after,'page1');
   return Response.json({data:{shop:{myshopifyDomain:SHOP_DOMAIN},currentAppInstallation:{accessScopes:[{handle:'read_orders'}]},
     orders:{pageInfo:{hasNextPage:false},nodes:[{id:'gid://shopify/Order/20',name:'#20',createdAt:new Date(start),updatedAt:new Date(start),
     test:false,cancelledAt:null,displayFulfillmentStatus:'FULFILLED',displayFinancialStatus:'PAID',paymentGatewayNames:['card'],
     billingAddress:{name:'Buyer'},lineItems:{nodes:[{title:'Pack',currentQuantity:2}],pageInfo:{hasNextPage:false}},
     currentTotalPriceSet:{shopMoney:{amount:'10',currencyCode:'INR'}}}]}}});
 });
 const result=await reader.deskPage('updated_at:>2026-12-01','page1');
 assert.equal(result.orders[0].customerName,'Buyer');
 assert.equal(result.orders[0].items[0].qty,2);
});
